require('dotenv').config();
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const db = new DatabaseSync('data.db');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, hash TEXT);
CREATE TABLE IF NOT EXISTS tx(id INTEGER PRIMARY KEY, user_id INTEGER, type TEXT, title TEXT,
  amount REAL, category TEXT, date TEXT);
`);

const app = express();
app.use(express.json());
app.use(express.static('public'));
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

const auth = (req, res, next) => {
  try {
    req.uid = jwt.verify((req.headers.authorization || '').slice(7), SECRET).id;
    next();
  } catch {
    res.status(401).json({ error: 'Please log in again' });
  }
};

// ---------- AI helpers ----------
const CATS = ['Food', 'Transport', 'Education', 'Entertainment', 'Shopping', 'Bills', 'Health', 'Other'];
const RULES = {
  Food: /food|lunch|dinner|breakfast|cafe|pizza|swiggy|zomato|canteen|tea|coffee|snack|mess/i,
  Transport: /bus|metro|uber|ola|fuel|petrol|auto|train|cab|ticket/i,
  Education: /book|course|fee|exam|print|udemy|notes|stationery|xerox/i,
  Entertainment: /movie|netflix|spotify|game|prime|party|trip/i,
  Shopping: /amazon|flipkart|cloth|shoes|myntra|shirt|bag/i,
  Bills: /recharge|rent|wifi|electric|bill|hostel/i,
  Health: /doctor|medicine|pharmacy|gym|hospital/i,
};

async function askClaude(prompt, max = 300) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-5-5',
        max_tokens: max,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const d = await r.json();
    return d.content?.[0]?.text?.trim() || null;
  } catch {
    return null;
  }
}

async function categorize(title) {
  for (const [c, re] of Object.entries(RULES)) if (re.test(title)) return c;
  const out = await askClaude(
    `Classify this student expense into exactly one of: ${CATS.join(', ')}.
Expense: "${title}". Reply with the category word only.`, 10);
  return CATS.find(c => out && out.includes(c)) || 'Other';
}

// ---------- Auth ----------
app.post('/api/register', (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password || password.length < 6)
    return res.status(400).json({ error: 'Name, email and a 6+ character password are required' });
  try {
    const result = db.prepare('INSERT INTO users(name,email,hash) VALUES(?,?,?)')
      .run(name, email.toLowerCase(), bcrypt.hashSync(password, 10));
    const id = Number(result.lastInsertRowid);
    res.json({ token: jwt.sign({ id }, SECRET, { expiresIn: '7d' }), name });
  } catch {
    res.status(400).json({ error: 'Email already registered' });
  }
});

app.post('/api/login', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email=?').get((req.body.email || '').toLowerCase());
  if (!u || !bcrypt.compareSync(req.body.password || '', u.hash))
    return res.status(401).json({ error: 'Wrong email or password' });
  res.json({ token: jwt.sign({ id: Number(u.id) }, SECRET, { expiresIn: '7d' }), name: u.name });
});

// ---------- Transactions (CRUD) ----------
app.get('/api/tx', auth, (req, res) => {
  const rows = db.prepare('SELECT * FROM tx WHERE user_id=? ORDER BY date DESC, id DESC').all(req.uid);
  res.json(rows.map(r => ({ ...r })));
});

app.post('/api/tx', auth, async (req, res) => {
  const { type, title, amount, date } = req.body;
  let { category } = req.body;
  if (!['income', 'expense'].includes(type) || !title || !(amount > 0))
    return res.status(400).json({ error: 'Invalid transaction' });
  if (!category) category = type === 'income' ? 'Income' : await categorize(title);
  const result = db.prepare('INSERT INTO tx(user_id,type,title,amount,category,date) VALUES(?,?,?,?,?,?)')
    .run(req.uid, type, title, amount, category, date || new Date().toISOString().slice(0, 10));
  res.json({ id: Number(result.lastInsertRowid), category });
});

app.put('/api/tx/:id', auth, (req, res) => {
  const { title, amount, category, date } = req.body;
  db.prepare('UPDATE tx SET title=?,amount=?,category=?,date=? WHERE id=? AND user_id=?')
    .run(title, amount, category, date, Number(req.params.id), req.uid);
  res.json({ ok: true });
});

app.delete('/api/tx/:id', auth, (req, res) => {
  db.prepare('DELETE FROM tx WHERE id=? AND user_id=?').run(Number(req.params.id), req.uid);
  res.json({ ok: true });
});

// ---------- Summary + AI ----------
function summary(uid) {
  const rows = db.prepare('SELECT * FROM tx WHERE user_id=?').all(uid);
  const month = new Date().toISOString().slice(0, 7);
  const sum = (a) => a.reduce((s, t) => s + t.amount, 0);
  const income = sum(rows.filter(t => t.type === 'income'));
  const expense = sum(rows.filter(t => t.type === 'expense'));
  const cur = rows.filter(t => t.date.startsWith(month));
  const byCat = {};
  cur.filter(t => t.type === 'expense').forEach(t => {
    byCat[t.category] = (byCat[t.category] || 0) + t.amount;
  });
  const monthly = {};
  rows.forEach(t => {
    const m = t.date.slice(0, 7);
    monthly[m] = monthly[m] || { income: 0, expense: 0 };
    monthly[m][t.type] += t.amount;
  });
  const months = Object.keys(monthly).sort().slice(-6);
  const last3 = months.slice(-3).map(m => monthly[m].expense);
  const forecast = last3.length ? Math.round(last3.reduce((a, b) => a + b, 0) / last3.length) : 0;
  return {
    balance: income - expense, income, expense, byCat, months,
    monthly: months.map(m => monthly[m]), forecast,
    monthIncome: sum(cur.filter(t => t.type === 'income')),
    monthExpense: sum(cur.filter(t => t.type === 'expense')),
  };
}

app.get('/api/summary', auth, (req, res) => res.json(summary(req.uid)));

app.post('/api/insights', auth, async (req, res) => {
  const s = summary(req.uid);
  const top = Object.entries(s.byCat).sort((a, b) => b[1] - a[1])[0];
  const ai = await askClaude(
    `You are a friendly budgeting coach for college students in India.
Data (INR): this month income ${s.monthIncome}, expenses ${s.monthExpense}, by category ${JSON.stringify(s.byCat)},
forecast next month ${s.forecast}. Give 3 short, specific, practical saving tips as a plain list. Max 70 words.`, 250);
  const fallback = !top
    ? 'Add a few expenses and I will start spotting patterns for you.'
    : `Your biggest spend this month is ${top[0]} (₹${Math.round(top[1])}). ` +
      (s.monthExpense > s.monthIncome
        ? 'You are spending more than you earn - set a weekly limit. '
        : 'You are within budget - try saving 20% of income first. ') +
      `Expected spend next month: ₹${s.forecast}.`;
  res.json({ text: ai || fallback, ai: !!ai });
});
// ---------- Budget & Goals ----------
db.exec(`
CREATE TABLE IF NOT EXISTS budgets(user_id INTEGER PRIMARY KEY, amount REAL);
CREATE TABLE IF NOT EXISTS goals(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, target REAL, saved REAL DEFAULT 0);
`);

app.get('/api/budget', auth, (req, res) => {
  const row = db.prepare('SELECT amount FROM budgets WHERE user_id=?').get(req.uid);
  res.json({ amount: row ? row.amount : 0 });
});

app.put('/api/budget', auth, (req, res) => {
  const amount = Number(req.body.amount);
  if (!(amount >= 0)) return res.status(400).json({ error: 'Invalid amount' });
  db.prepare('INSERT INTO budgets(user_id,amount) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET amount=excluded.amount')
    .run(req.uid, amount);
  res.json({ ok: true });
});

app.get('/api/goals', auth, (req, res) => {
  const rows = db.prepare('SELECT * FROM goals WHERE user_id=? ORDER BY id DESC').all(req.uid);
  res.json(rows.map(r => ({ ...r })));
});

app.post('/api/goals', auth, (req, res) => {
  const { name, target } = req.body;
  if (!name || !(target > 0)) return res.status(400).json({ error: 'Enter a goal name and target amount' });
  const result = db.prepare('INSERT INTO goals(user_id,name,target,saved) VALUES(?,?,?,0)').run(req.uid, name, target);
  res.json({ id: Number(result.lastInsertRowid) });
});

app.post('/api/goals/:id/add', auth, (req, res) => {
  const amount = Number(req.body.amount);
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter a valid amount' });
  db.prepare('UPDATE goals SET saved = saved + ? WHERE id=? AND user_id=?').run(amount, Number(req.params.id), req.uid);
  res.json({ ok: true });
});

app.delete('/api/goals/:id', auth, (req, res) => {
  db.prepare('DELETE FROM goals WHERE id=? AND user_id=?').run(Number(req.params.id), req.uid);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Student Expense running on http://localhost:' + PORT));