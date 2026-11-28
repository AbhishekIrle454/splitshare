require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'splitdb',
  port: Number(process.env.DB_PORT) || 5432,
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false
});

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.status(200).json({ status: 'healthy', database: 'connected' });
  } catch (err) {
    res.status(500).json({ status: 'unhealthy', error: err.message });
  }
});

// Create a new group
app.post('/api/groups', async (req, res) => {
  const { name, members } = req.body;
  if (!name || !Array.isArray(members) || members.length < 2) {
    return res.status(400).json({ error: 'Please enter a group name and at least 2 members.' });
  }

  const cleanMembers = [...new Set(members.map(m => m.trim()).filter(Boolean))];
  if (cleanMembers.length < 2) {
    return res.status(400).json({ error: 'Please enter at least 2 unique member names.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const groupCode = crypto.randomBytes(3).toString('hex').toUpperCase();

    const groupRes = await client.query(
      'INSERT INTO groups (group_code, name) VALUES ($1, $2) RETURNING id, group_code, name',
      [groupCode, name.trim()]
    );
    const group = groupRes.rows[0];

    for (const memberName of cleanMembers) {
      await client.query(
        'INSERT INTO members (group_id, name) VALUES ($1, $2)',
        [group.id, memberName]
      );
    }

    await client.query('COMMIT');
    res.status(201).json(group);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Add an extra member to an existing group while splitting
app.post('/api/groups/:code/members', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const name = (req.body.name || '').trim();
  if (!name) {
    return res.status(400).json({ error: 'Please enter a valid member name.' });
  }

  try {
    const groupRes = await pool.query('SELECT id FROM groups WHERE group_code = $1', [code]);
    if (groupRes.rows.length === 0) {
      return res.status(404).json({ error: 'Group not found.' });
    }
    const groupId = groupRes.rows[0].id;

    const existing = await pool.query(
      'SELECT id, name FROM members WHERE group_id = $1 AND LOWER(name) = LOWER($2)',
      [groupId, name]
    );
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Member already exists in this group.' });
    }

    const insertRes = await pool.query(
      'INSERT INTO members (group_id, name) VALUES ($1, $2) RETURNING id, name',
      [groupId, name]
    );
    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fetch group details, members, expenses, and net settlements
app.get('/api/groups/:code', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  try {
    const groupRes = await pool.query('SELECT * FROM groups WHERE group_code = $1', [code]);
    if (groupRes.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid group code or group does not exist.' });
    }

    const group = groupRes.rows[0];
    const membersRes = await pool.query(
      'SELECT id, name FROM members WHERE group_id = $1 ORDER BY id ASC',
      [group.id]
    );
    const expensesRes = await pool.query(
      `SELECT e.id, e.description, e.amount, e.created_at, m.name AS paid_by_name
       FROM expenses e
       JOIN members m ON e.paid_by = m.id
       WHERE e.group_id = $1
       ORDER BY e.created_at DESC`,
      [group.id]
    );
    const splitsRes = await pool.query(
      `SELECT es.member_id, es.share_amount
       FROM expense_splits es
       JOIN expenses e ON es.expense_id = e.id
       WHERE e.group_id = $1`,
      [group.id]
    );

    const balances = {};
    membersRes.rows.forEach(m => {
      balances[m.id] = { id: m.id, name: m.name, net: 0 };
    });

    const rawExpenses = await pool.query(
      'SELECT paid_by, amount FROM expenses WHERE group_id = $1',
      [group.id]
    );
    rawExpenses.rows.forEach(e => {
      balances[e.paid_by].net += parseFloat(e.amount);
    });

    splitsRes.rows.forEach(s => {
      balances[s.member_id].net -= parseFloat(s.share_amount);
    });

    const settlements = calculateSettlements(Object.values(balances));
    const totalSpent = rawExpenses.rows.reduce((sum, e) => sum + parseFloat(e.amount), 0);

    res.json({
      group,
      members: membersRes.rows,
      expenses: expensesRes.rows,
      settlements,
      totalSpent: totalSpent.toFixed(2)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a new split expense
app.post('/api/groups/:code/expenses', async (req, res) => {
  const code = req.params.code.trim().toUpperCase();
  const { paid_by, description, amount, split_between } = req.body;

  const numAmount = parseFloat(amount);
  if (!paid_by || !description || isNaN(numAmount) || numAmount <= 0 || !Array.isArray(split_between) || split_between.length === 0) {
    return res.status(400).json({ error: 'Please fill in all fields properly.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const groupRes = await client.query(
      'SELECT id FROM groups WHERE group_code = $1 FOR UPDATE',
      [code]
    );
    if (groupRes.rows.length === 0) throw new Error('Group not found.');
    const groupId = groupRes.rows[0].id;

    const expRes = await client.query(
      'INSERT INTO expenses (group_id, paid_by, description, amount) VALUES ($1, $2, $3, $4) RETURNING id',
      [groupId, paid_by, description.trim(), numAmount]
    );
    const expenseId = expRes.rows[0].id;

    const count = split_between.length;
    const baseShare = Math.floor((numAmount / count) * 100) / 100;
    let remainder = Math.round((numAmount - baseShare * count) * 100) / 100;

    for (let i = 0; i < count; i++) {
      let share = baseShare;
      if (remainder > 0) {
        share = Math.round((share + 0.01) * 100) / 100;
        remainder = Math.round((remainder - 0.01) * 100) / 100;
      }
      await client.query(
        'INSERT INTO expense_splits (expense_id, member_id, share_amount) VALUES ($1, $2, $3)',
        [expenseId, split_between[i], share]
      );
    }

    await client.query('COMMIT');
    res.status(201).json({ message: 'Expense added successfully!', expenseId });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Delete an expense
app.delete('/api/expenses/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM expenses WHERE id = $1', [req.params.id]);
    res.json({ message: 'Expense deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function calculateSettlements(memberBalances) {
  const debtors = [];
  const creditors = [];

  memberBalances.forEach(m => {
    const net = Math.round(m.net * 100) / 100;
    if (net < -0.01) debtors.push({ name: m.name, amount: -net });
    else if (net > 0.01) creditors.push({ name: m.name, amount: net });
  });

  const txns = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].amount, creditors[j].amount);
    txns.push({
      from: debtors[i].name,
      to: creditors[j].name,
      amount: pay.toFixed(2)
    });
    debtors[i].amount -= pay;
    creditors[j].amount -= pay;
    if (debtors[i].amount < 0.01) i++;
    if (creditors[j].amount < 0.01) j++;
  }
  return txns;
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});