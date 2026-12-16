const { randomUUID } = require('crypto');
jest.mock('../../src/services/notificationService', () => ({ sendSSENotification: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({isProUser: async () => true}));
const db = require('../../src/config/database');
const events = require('../../src/services/inAppEvents');
const scheduler = require('../../src/services/inAppNotificationScheduler');
const id = randomUUID();
const query = (sql) => db.query(sql, [id]);
const notices = async () => (await query('SELECT * FROM notifications WHERE user_id=$1')).rows;

beforeAll(async () => {
  await db.query(`INSERT INTO users (id,email,username,password_hash,last_login_at)
    VALUES ($1,$2,$3,'test',now())`, [id,id+'@example.com',id.slice(0,10)]);
});
afterAll(async () => {
  await query('DELETE FROM users WHERE id=$1');
  await db.pool.end();
});

test.each(Object.keys(scheduler.queries))('scan %s uses valid SQL', async kind => {
  await scheduler.scan(kind);
});

test('concurrent delivery claims only once and does not resurface after deletion', async () => {
  const issue = () => events.send(id,'payment_failed','invoice','Review your payment method.');
  await Promise.all([issue(),issue()]);
  expect(await notices()).toHaveLength(1);
  await events.resolve(id,'payment_failed','invoice');
  expect((await notices())[0]).toMatchObject({ read:true, data:{resolved:true} });
  await query('DELETE FROM notifications WHERE user_id=$1');
  await issue();
  expect(await notices()).toHaveLength(0);
});

test('engagement opt out and product updates are independent', async () => {
  await query(`INSERT INTO trades (user_id,symbol,entry_price,quantity,side,trade_date)
    SELECT $1,'TEST',10,1,'long',current_date FROM generate_series(1,100)`);
  await query(`INSERT INTO import_logs (user_id,broker,file_name,status) VALUES ($1,'csv','test','completed')`);
  await query('UPDATE users SET notify_engagement=false,notify_product_updates=true WHERE id=$1');
  await scheduler.scan('trade_milestone');
  await scheduler.scan('feature_available');
  expect((await notices()).map(n=>n.type)).toEqual(['feature_available']);
  await query('UPDATE users SET notify_engagement=true WHERE id=$1');
  await scheduler.scan('trade_milestone');
  await scheduler.scan('trade_milestone');
  expect((await notices()).filter(n=>n.type==='trade_milestone')).toHaveLength(1);
});

test('sync incident and recovery', async () => {
  const {rows:[connection]}=await query(`INSERT INTO broker_connections(user_id,broker_type,connection_status,auto_sync_enabled)
    VALUES ($1,'ibkr','active',true) RETURNING id`);
  const log = (status,minutes) => db.query(`INSERT INTO broker_sync_logs(user_id,connection_id,sync_type,status,completed_at)
    VALUES ($1,$2,'scheduled',$3,now()-$4*interval '1 minute')`,[id,connection.id,status,minutes]);
  await log('failed',4);
  await scheduler.syncHealth();
  expect((await notices()).filter(n=>n.type==='sync_failed')).toHaveLength(0);
  await log('failed',3);
  await scheduler.syncHealth();
  await log('failed',2);
  await scheduler.syncHealth();
  await log('completed',1);
  await scheduler.syncHealth();
  await scheduler.syncHealth();
  const rows=await notices();
  expect(rows.filter(n=>n.type==='sync_failed')).toHaveLength(1);
  expect(rows.find(n=>n.type==='sync_failed').read).toBe(true);
  expect(rows.filter(n=>n.type==='sync_recovered')).toHaveLength(1);
  await scheduler.closeResolved();
});

test('partial and review outcomes produce one actionable notification per file', async () => {
  await events.importResult(id,'a',{ imported:3, failed:1, review:2 });
  await events.importResult(id,'b',{ imported:3, failed:1, review:0 });
  await events.importResult(id,'c',{ imported:3, failed:0, review:0 });
  const rows=(await notices()).filter(n=>n.type.startsWith('import_'));
  expect(rows).toHaveLength(2);
  expect(rows.find(n=>n.type==='import_review').data.importId).toBe('a');
  expect(rows.find(n=>n.type==='import_partial').data.importId).toBe('b');
});

test('only unseen long imports get a completion alert', async () => {
  await db.query("UPDATE in_app_rollout SET installed_at=now()-interval '1 day' WHERE id=1");
  await query(`INSERT INTO import_logs (user_id,broker,file_name,status,created_at,completed_at,trades_imported,result_seen_at)
    VALUES ($1,'csv','a','completed',now()-interval '3 minutes',now()-interval '1 minute',10,null),
           ($1,'csv','b','completed',now()-interval '3 minutes',now()-interval '1 minute',10,now()),
           ($1,'csv','c','completed',now()-interval '70 seconds',now()-interval '1 minute',10,null)`);
  await scheduler.scan('import_done');
  expect((await notices()).filter(n=>n.type==='import_done')).toHaveLength(1);
});

test('journal prompt honors local evening and resolves after an entry', async () => {
  await query(`UPDATE users SET timezone=(SELECT name FROM pg_timezone_names
    WHERE name LIKE 'Etc/GMT%' AND extract(hour FROM now() AT TIME ZONE name)=20 LIMIT 1) WHERE id=$1`);
  await query(`INSERT INTO trades(user_id,symbol,entry_price,quantity,side,trade_date,exit_time,exit_price)
    VALUES ($1,'TEST',10,1,'long',current_date,now()-interval '5 minutes',11)`);
  await scheduler.scan('journal_prompt');
  const note=(await notices()).find(n=>n.type==='journal_prompt');
  expect(note.read).toBe(false);
  await db.query('INSERT INTO diary_entries(user_id,entry_date,content) VALUES ($1,$2,$3)', [id,note.data.date,'Reviewed']);
  await scheduler.closeResolved();
  expect((await notices()).find(n=>n.type==='journal_prompt').read).toBe(true);
});

test('behavior alerts require recurrence and respect the weekly limit', async () => {
  const pattern = delay => db.query(`INSERT INTO behavioral_patterns(user_id, pattern_type, detected_at, severity, confidence_score)
    VALUES ($1,'overtrading',now()-$2*interval '1 hour','high',0.9)`,[id,delay]);
  await pattern(3);
  await scheduler.scan('pattern_detected');
  expect((await notices()).filter(n=>n.type==='pattern_detected')).toHaveLength(0);
  await pattern(2);
  await scheduler.scan('pattern_detected');
  await pattern(1);
  await scheduler.scan('pattern_detected');
  expect((await notices()).filter(n=>n.type==='pattern_detected')).toHaveLength(1);
});
