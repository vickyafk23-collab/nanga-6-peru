const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || 'naanga6';
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Helper: Hash password securely with SHA-256
function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

// Helper: Approx. All-India JEE Main Percentile Estimator (scaled to 300)
function estimateIndiaPercentile(score, maxScore) {
  if (maxScore <= 0) return 0;
  const scaled = (score / maxScore) * 300;
  const anchors = [
    [-75, 0.5], [0, 28.0], [15, 48.0], [30, 65.0], [45, 76.5],
    [60, 84.0], [80, 90.2], [100, 93.8], [120, 96.1], [140, 97.6],
    [160, 98.55], [180, 99.15], [200, 99.52], [220, 99.75],
    [240, 99.88], [260, 99.94], [280, 99.98], [300, 100.0]
  ];
  if (scaled <= anchors[0][0]) return 0.1;
  if (scaled >= 300) return 100.0;
  for (let i = 0; i < anchors.length - 1; i++) {
    const [m1, p1] = anchors[i];
    const [m2, p2] = anchors[i + 1];
    if (scaled >= m1 && scaled <= m2) {
      return Number((p1 + ((scaled - m1) / (m2 - m1)) * (p2 - p1)).toFixed(2));
    }
  }
  return 50.0;
}

// Helper: Evaluate & save a session (manual or auto-timeout)
async function evaluateAndSave(session, test, autoSubmitted) {
  const qNums = Object.keys(test.answer_key).map(Number).sort((a, b) => a - b);
  let correct = 0, wrong = 0, unattempted = 0, score = 0;
  const breakdown = [];

  for (const q of qNums) {
    const official = String(test.answer_key[q]).trim().toUpperCase();
    const userAns = session.answers && session.answers[q]
      ? String(session.answers[q]).trim().toUpperCase()
      : '';
    let status = 'Unattempted', marks = 0;

    if (!userAns) {
      unattempted++;
    } else if (userAns === official) {
      correct++;
      status = 'Correct';
      marks = Number(test.marks_pos);
      score += marks;
    } else {
      wrong++;
      status = 'Incorrect';
      marks = -Number(test.marks_neg);
      score += marks;
    }
    breakdown.push({ q, userAns: userAns || '—', official, status, marks });
  }

  const maxScore = qNums.length * Number(test.marks_pos);
  const attempted = correct + wrong;
  const accuracy = attempted ? Math.round((correct / attempted) * 100) : 0;
  const timeSec = Math.min(
    test.duration * 60,
    Math.max(1, Math.round((Date.now() - new Date(session.started_at).getTime()) / 1000))
  );
  const indiaPercentile = estimateIndiaPercentile(score, maxScore);

  const { data: user } = await supabase
    .from('omr_users')
    .select('username')
    .eq('id', session.user_id)
    .single();

  const { data: sub, error } = await supabase
    .from('omr_submissions')
    .insert({
      test_id: test.id,
      test_title: test.title,
      user_id: session.user_id,
      username: user ? user.username : 'Student',
      score,
      max_score: maxScore,
      correct_count: correct,
      wrong_count: wrong,
      unattempted_count: unattempted,
      accuracy,
      time_sec: timeSec,
      india_percentile: indiaPercentile,
      group_percentile: null,
      auto_submitted: autoSubmitted,
      breakdown
    })
    .select()
    .single();

  if (error) throw error;

  await supabase
    .from('omr_sessions')
    .update({ submitted: true })
    .eq('id', session.id);

  return sub;
}

// ==================== AUTH ROUTES ====================
app.post('/api/auth/signup', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (username.length < 3 || password.length < 4) {
    return res.status(400).json({ error: 'Username (min 3) and password (min 4) required.' });
  }
  const { data, error } = await supabase
    .from('omr_users')
    .insert({ username, password_hash: hashPassword(password) })
    .select('id, username, created_at')
    .single();

  if (error) {
    return res.status(400).json({ error: 'Username already exists. Please Sign In instead.' });
  }
  res.json({ user: data });
});

app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const { data: user } = await supabase
    .from('omr_users')
    .select('id, username, password_hash')
    .ilike('username', username)
    .single();

  if (!user || user.password_hash !== hashPassword(password)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }
  res.json({ user: { id: user.id, username: user.username } });
});

// ==================== PUBLIC / STUDENT ROUTES ====================
app.get('/api/tests', async (req, res) => {
  const { data, error } = await supabase
    .from('omr_tests')
    .select('id, title, duration, marks_pos, marks_neg, q_count, created_at')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ tests: data || [] });
});

// Start or resume an OMR session (does NOT leak the answer key)
app.post('/api/exam/start', async (req, res) => {
  const { userId, testId } = req.body;
  const { data: test } = await supabase
    .from('omr_tests')
    .select('id, title, duration, marks_pos, marks_neg, q_count, answer_key')
    .eq('id', testId)
    .single();
  if (!test) return res.status(404).json({ error: 'Test not found.' });

  const questionMeta = Object.keys(test.answer_key)
    .map(Number)
    .sort((a, b) => a - b)
    .map(q => ({
      q,
      isNumerical: !['A', 'B', 'C', 'D'].includes(String(test.answer_key[q]).toUpperCase())
    }));

  let { data: session } = await supabase
    .from('omr_sessions')
    .select('*')
    .eq('user_id', userId)
    .eq('test_id', testId)
    .single();

  if (session && session.submitted) {
    return res.status(400).json({ error: 'You have already submitted this test.' });
  }

  if (!session) {
    const endTime = new Date(Date.now() + test.duration * 60 * 1000).toISOString();
    const { data: created, error } = await supabase
      .from('omr_sessions')
      .insert({ user_id: userId, test_id: testId, end_time: endTime, answers: {}, review: {} })
      .select()
      .single();
    if (error) return res.status(500).json({ error: error.message });
    session = created;
  }

  res.json({
    session: {
      id: session.id,
      answers: session.answers || {},
      review: session.review || {},
      endTime: new Date(session.end_time).getTime(),
      startedAt: new Date(session.started_at).getTime()
    },
    test: {
      id: test.id,
      title: test.title,
      duration: test.duration,
      qCount: test.q_count,
      questionMeta
    }
  });
});

// Auto-save OMR answers while test is running
app.post('/api/exam/save', async (req, res) => {
  const { sessionId, answers, review } = req.body;
  await supabase
    .from('omr_sessions')
    .update({ answers: answers || {}, review: review || {} })
    .eq('id', sessionId)
    .eq('submitted', false);
  res.json({ ok: true });
});

// Submit & instantly evaluate OMR
app.post('/api/exam/submit', async (req, res) => {
  try {
    const { sessionId, answers, review, autoSubmitted } = req.body;
    const { data: session } = await supabase
      .from('omr_sessions')
      .select('*')
      .eq('id', sessionId)
      .single();
    if (!session || session.submitted) {
      return res.status(400).json({ error: 'Session already submitted or not found.' });
    }

    session.answers = answers || session.answers || {};
    session.review = review || session.review || {};

    const { data: test } = await supabase
      .from('omr_tests')
      .select('*')
      .eq('id', session.test_id)
      .single();

    const sub = await evaluateAndSave(session, test, Boolean(autoSubmitted));
    res.json({ submission: sub });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Student private dashboard scores
app.get('/api/student/:userId/submissions', async (req, res) => {
  const { data, error } = await supabase
    .from('omr_submissions')
    .select('*')
    .eq('user_id', req.params.userId)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ submissions: data || [] });
});

// ==================== ADMIN ROUTES ====================
function checkAdmin(req, res, next) {
  if (req.headers['x-admin-passcode'] !== ADMIN_PASSCODE) {
    return res.status(401).json({ error: 'Unauthorized admin passcode.' });
  }
  next();
}

app.post('/api/admin/verify', checkAdmin, (req, res) => res.json({ ok: true }));

app.post('/api/admin/tests', checkAdmin, async (req, res) => {
  const { title, duration, marksPos, marksNeg, answerKey } = req.body;
  const qCount = Object.keys(answerKey || {}).length;
  if (!title || qCount === 0) return res.status(400).json({ error: 'Title and answer key required.' });
  const id = 'test_' + Date.now();
  const { data, error } = await supabase
    .from('omr_tests')
    .insert({
      id,
      title,
      duration: Number(duration) || 180,
      marks_pos: Number(marksPos),
      marks_neg: Number(marksNeg),
      q_count: qCount,
      answer_key: answerKey
    })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ test: data });
});

app.delete('/api/admin/tests/:id', checkAdmin, async (req, res) => {
  try {
    const testId = req.params.id;
    await supabase.from('omr_sessions').delete().eq('test_id', testId);
    await supabase.from('omr_submissions').delete().eq('test_id', testId);

    const { error } = await supabase.from('omr_tests').delete().eq('id', testId);
    if (error) return res.status(500).json({ error: error.message });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/overview', checkAdmin, async (req, res) => {
  const [{ data: tests }, { data: users }, { data: submissions }] = await Promise.all([
    supabase.from('omr_tests').select('id, title, duration, marks_pos, marks_neg, q_count, created_at').order('created_at', { ascending: false }),
    supabase.from('omr_users').select('id, username, created_at').order('created_at', { ascending: false }),
    supabase.from('omr_submissions').select('*').order('score', { ascending: false })
  ]);
  res.json({ tests: tests || [], users: users || [], submissions: submissions || [] });
});

// Calculate Group Percentiles among everyone who took the test
app.post('/api/admin/calculate-group-percentile', checkAdmin, async (req, res) => {
  const { testId } = req.body;
  let query = supabase.from('omr_submissions').select('id, test_id, score');
  if (testId && testId !== 'all') query = query.eq('test_id', testId);
  const { data: subs } = await query;
  if (!subs || !subs.length) return res.json({ updated: 0 });

  const byTest = {};
  subs.forEach(s => {
    byTest[s.test_id] = byTest[s.test_id] || [];
    byTest[s.test_id].push(s);
  });

  let updated = 0;
  for (const tid of Object.keys(byTest)) {
    const group = byTest[tid];
    const total = group.length;
    for (const row of group) {
      const lessOrEqual = group.filter(o => Number(o.score) <= Number(row.score)).length;
      const pct = Number(((lessOrEqual / total) * 100).toFixed(2));
      await supabase.from('omr_submissions').update({ group_percentile: pct }).eq('id', row.id);
      updated++;
    }
  }
  res.json({ updated });
});

// Background auto-submit check every 60s for expired 3-hour sessions
setInterval(async () => {
  try {
    const { data: expired } = await supabase
      .from('omr_sessions')
      .select('*')
      .eq('submitted', false)
      .lt('end_time', new Date().toISOString());

    for (const session of expired || []) {
      const { data: test } = await supabase.from('omr_tests').select('*').eq('id', session.test_id).single();
      if (test) await evaluateAndSave(session, test, true);
    }
  } catch (err) {
    console.error('Auto-submit worker error:', err.message);
  }
}, 60 * 1000);

app.listen(PORT, () => console.log(`Naanga 6 Peru OMR server running on port ${PORT}`));
