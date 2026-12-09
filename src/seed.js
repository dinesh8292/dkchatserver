import bcrypt from 'bcryptjs';
import { newId, pool, query } from './db.js';

const DEMO_PASSWORD = 'password123';

const demoUsers = [
  { username: 'arjun', name: 'Arjun Mehta', phone: '9000000001', about: 'Building dkchat 🚀' },
  { username: 'priya', name: 'Priya Sharma', phone: '9000000002', about: 'Coffee, code and sunsets ☕' },
  { username: 'rahul', name: 'Rahul Verma', phone: '9000000003', about: 'Always up for a trip 🏔️' },
  { username: 'neha', name: 'Neha Kapoor', phone: '9000000004', about: 'Design is thinking made visible.' },
  { username: 'sam', name: 'Sam Wilson', phone: '9000000005', about: 'Just here for the memes.' },
];

const invite = (suffix) => `dkchat-demo-${suffix}`;

async function main() {
  console.log('[seed] creating demo accounts...');
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const users = {};

  for (const u of demoUsers) {
    await query(
      `INSERT IGNORE INTO users (username, name, phone, about, password_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [u.username, u.name, u.phone, u.about, hash]
    );
    const { rows } = await query('SELECT * FROM users WHERE username = $1', [
      u.username,
    ]);
    users[u.username] = rows[0];
  }

  const ids = Object.values(users).map((u) => u.id);
  for (const owner of ids) {
    for (const contact of ids) {
      if (owner === contact) continue;
      await query(
        `INSERT IGNORE INTO contacts (owner_id, contact_id) VALUES ($1, $2)`,
        [owner, contact]
      );
    }
  }

  const chatCount = await query('SELECT count(*) AS count FROM chats');
  if (Number(chatCount.rows[0].count) > 0) {
    console.log('[seed] chats already exist, skipping demo conversations');
  } else {
    console.log('[seed] creating demo chats and messages...');
    const A = users.arjun.id;
    const P = users.priya.id;
    const R = users.rahul.id;
    const N = users.neha.id;

    // ---- direct chat ----
    const directId = newId();
    await query(
      `INSERT INTO chats (id, type, created_by, is_public)
       VALUES ($1, 'direct', $2, FALSE)`,
      [directId, A]
    );
    await query(
      `INSERT INTO chat_members (chat_id, user_id, role, last_read_at)
       VALUES ($1,$2,'member', now()), ($1,$3,'member', now())`,
      [directId, A, P]
    );

    const msg = (chatId, senderId, content, minutesAgo) =>
      query(
        `INSERT INTO messages (chat_id, sender_id, type, content, created_at)
         VALUES ($1, $2, 'text', $3,
                 DATE_SUB(UTC_TIMESTAMP(3), INTERVAL $4 MINUTE))`,
        [chatId, senderId, content, String(minutesAgo)]
      );

    await msg(directId, P, 'Hey Arjun! Did you see the new dkchat update? 😍', 122);
    await msg(directId, A, 'Just opened it. The interface is so clean!', 120);
    await msg(directId, P, 'Right? Voice notes, status, calls... everything is here.', 117);
    await msg(directId, A, 'Let’s test a call later.', 112);
    await msg(directId, P, 'Deal 👍', 110);

    // ---- group ----
    const groupId = newId();
    await query(
      `INSERT INTO chats (id, type, name, description, invite_code, created_by)
       VALUES ($1, 'group', 'Weekend Squad', 'Trips, food and good vibes 🏔️', $2, $3)`,
      [groupId, invite('weekend'), A]
    );
    await query(
      `INSERT INTO chat_members (chat_id, user_id, role, last_read_at)
       VALUES ($1,$2,'owner', DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 52 MINUTE)),
              ($1,$3,'member', now()), ($1,$4,'member', now()),
              ($1,$5,'member', now())`,
      [groupId, A, P, R, N]
    );
    await query(
      `INSERT INTO messages (chat_id, type, content, created_at)
       VALUES ($1, 'system', 'arjun created the group "Weekend Squad"',
               DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 65 MINUTE))`,
      [groupId]
    );
    await msg(groupId, A, "Who's up for a trip this weekend? 🏔️", 60);
    await msg(groupId, R, 'Count me in!', 58);
    await msg(groupId, N, 'Same here 🙌', 55);
    await msg(groupId, P, "I'll book the cab.", 50);

    // ---- channel ----
    const channelId = newId();
    await query(
      `INSERT INTO chats (id, type, name, description, invite_code, is_public, created_by)
       VALUES ($1, 'channel', 'DK Tech Daily', 'Daily bites of technology, design and AI.', $2, TRUE, $3)`,
      [channelId, invite('tech'), A]
    );
    await query(
      `INSERT INTO chat_members (chat_id, user_id, role)
       VALUES ($1,$2,'owner'), ($1,$3,'follower'), ($1,$4,'follower')`,
      [channelId, A, P, R]
    );
    await msg(channelId, A, 'Welcome to DK Tech Daily — daily bites of technology, design and AI. 🚀', 300);
    await msg(channelId, A, 'Meta AI is now built into dkchat statuses. Try it!', 240);

    // ---- community ----
    const communityId = newId();
    await query(
      `INSERT INTO chats (id, type, name, description, invite_code, is_public, created_by)
       VALUES ($1, 'community', 'College Friends', 'The batch that never really graduated.', $2, TRUE, $3)`,
      [communityId, invite('college'), P]
    );
    await query(
      `INSERT INTO chat_members (chat_id, user_id, role)
       VALUES ($1,$2,'owner'), ($1,$3,'admin'), ($1,$4,'member'), ($1,$5,'member')`,
      [communityId, P, A, R, N]
    );
    await msg(communityId, P, 'Reunion planning starts this week 🎓', 400);

    const campusId = newId();
    await query(
      `INSERT INTO chats (id, type, name, description, invite_code, parent_id, created_by)
       VALUES ($1, 'group', 'Campus Group', 'Photos, memories and reunion plans.', $2, $3, $4)`,
      [campusId, invite('campus'), communityId, P]
    );
    await query(
      `INSERT INTO chat_members (chat_id, user_id, role)
       VALUES ($1,$2,'owner'), ($1,$3,'member'), ($1,$4,'member'), ($1,$5,'member')`,
      [campusId, P, A, R, N]
    );
    await msg(campusId, P, 'Share your best campus photos below 📸', 200);
    await msg(campusId, R, 'Found this gem from the farewell party 😂', 190);

    // ---- statuses ----
    await query(
      `INSERT INTO statuses (user_id, type, content, background, privacy, created_at)
       VALUES ($1,'text','Coffee + code = perfect morning ☕','ocean','contacts', DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 30 MINUTE)),
              ($2,'text','Building dkchat 🚀','emerald','contacts', DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 20 MINUTE)),
              ($3,'text','Weekend loading... 🏕️','sunset','contacts', DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE))`,
      [P, A, R]
    );

    // ---- call history ----
    await query(
      `INSERT INTO calls (chat_id, caller_id, callee_id, type, status, started_at, ended_at, duration, created_at)
       VALUES ($1,$2,$3,'voice','ended',
               DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 DAY),
               DATE_ADD(DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 DAY), INTERVAL 5 MINUTE),
               300,
               DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 DAY))`,
      [directId, A, P]
    );
  }

  console.log('');
  console.log('[seed] done. Demo accounts (password: password123):');
  for (const u of demoUsers) {
    console.log(`   - ${u.username} / ${u.name}`);
  }
  await pool.end();
}

main().catch(async (err) => {
  console.error('[seed] failed:', err);
  try {
    await pool.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
