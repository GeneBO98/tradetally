const { randomUUID } = require('crypto');
const request = require('supertest');
const express = require('express');
const db = require('../../src/config/database');
const ai = require('../../src/utils/aiService');
jest.mock('../../src/utils/aiService', () => ({
  generateResponse: jest.fn()
}));
const app = express();
const id = randomUUID();
const other = randomUUID();
app.use(express.json(), (req,res,next) => { req.user = {id}; next(); }, require('../../src/routes/practice.routes'));
const choice = { style:'swing', focus:'reset' };
beforeAll(async () => {
  for (const user of [id,other]) {
    await db.query("INSERT INTO users(id,email,username,password_hash,timezone) VALUES ($1,$2,$3,'test','UTC')",
      [user,user+'@example.com',user.slice(0,12)]);
  }
  await db.query(`INSERT INTO trades(user_id,symbol,side,quantity,entry_price,exit_price,pnl,trade_date,tags,broker)
    SELECT $1::uuid,'SECRET','long',1,100,108,8,CURRENT_DATE,'{}'::text[],NULL::varchar FROM generate_series(1,4)
    UNION ALL SELECT $2::uuid,'SECRET','long',1,100,108,8,CURRENT_DATE,'{}'::text[],NULL::varchar
    UNION ALL SELECT $1::uuid,'SECRET','long',1,100,108,8,CURRENT_DATE,'{sample}','Sample'
    UNION ALL SELECT $1::uuid,'SECRET','long',1,100,108,8,CURRENT_DATE,'{sample}','IBKR'
    UNION ALL SELECT $1::uuid,'SECRET','long',1,100,NULL,NULL,CURRENT_DATE,'{}'::text[],NULL::varchar`,[id,other]);
});
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id IN ($1,$2)',[id,other]);
  await db.pool.end();
});
test('only real closed records in scope, repeat reviews update one date', async () => {
  const { body } = await request(app).get('/').expect(200);
  expect(body.sessions).toHaveLength(1);
  expect(body.sessions[0]).toMatchObject({trades:5,wins:5,net:40,stops:0});
  await request(app).put('/').send(choice).expect(200);
  const review = {day:body.sessions[0].day,focus:'reset',kept:true};
  await request(app).put('/review').send(review).expect(204);
  await request(app).put('/review').send({...review,kept:false}).expect(204);
  expect((await request(app).get('/')).body.sessions[0].kept).toBe(false);
  await request(app).put('/review').send({...review,focus:'plan'}).expect(409);
});
test('AI requires opt-in, uses counts only, and cannot inject extra settings',async () => {
  await request(app).post('/suggest').send(choice).expect(400);
  expect(ai.generateResponse).not.toHaveBeenCalled();
  ai.generateResponse.mockResolvedValue(JSON.stringify({
    name:'Review',description:'Five trades',requireStopLoss:true,rules:['Recorded risk','Checked plan'],autoAssignEnabled:true
  }));
  const {body} = await request(app).post('/suggest').send({...choice,consent:true}).expect(200);
  expect(body.draft.autoAssignEnabled).toBeUndefined();
  expect(ai.generateResponse.mock.calls[0][1]).not.toMatch(/SECRET|"net"|"day"/);
  ai.generateResponse.mockResolvedValue('{}');
  expect((await request(app).post('/suggest').send({...choice,consent:true})).body.draft).toBeNull();
});
