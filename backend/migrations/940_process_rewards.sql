-- Freeze past awards before changing the catalog.
UPDATE user_achievements ua SET points_awarded = a.points
FROM achievements a WHERE a.id = ua.achievement_id AND ua.earned_at IS NOT NULL AND ua.points_awarded IS NULL;

UPDATE achievements a SET points = v.xp, updated_at = now()
FROM (VALUES ('volume_king_i',10),('volume_king_ii',20),('volume_king_iii',30),
 ('big_win_i',25),('big_win_ii',50),('big_win_iii',75),
 ('high_roller_i',10),('high_roller_ii',20),('high_roller_iii',30),('high_roller_iv',40),
 ('journaled',150),('review_habit',200),('a_plus_execution',300),('cool_head',225),
 ('rule_follower',200),('risk_defined',150),('detailed_planner',175)) v(key,xp)
WHERE a.key=v.key;
UPDATE achievements SET is_active=false WHERE key IN ('quick_flip','early_bird_market_open','early_bird','night_owl','weekend_warrior');

INSERT INTO achievements(key,name,description,category,difficulty,points,max_progress,criteria)
SELECT key,name,description,'learning',tier::achievement_difficulty,xp,goal,
 jsonb_build_object('type','practice','metric',key,'secret',secret)
FROM (VALUES
 ('dear_diary','Dear Diary','Write a diary entry with at least 20 characters.', 'bronze',25,1,false),
 ('patience_pays','Patience Pays','Tag five past diary days no-trade with no entries or exits in your trade log.','silver',100,5,false),
 ('capital_protector','Capital Protector','Finish 20 consecutive active days on one account within its configured daily realized loss limit.','gold',250,20,false),
 ('self_aware','Self-Aware','Write review notes of at least 20 characters on ten losing trades.','silver',150,10,false),
 ('student_game','Student of the Game','Tag diary entries weekly-review in four different weeks.','silver',150,4,false),
 ('process_profit','Process Over Profit','Follow your plan on ten reviewed losing trades.','gold',200,10,false),
 ('consistency_key','Consistency Is Key','Write a diary entry on 30 consecutive weekdays.','gold',300,30,false),
 ('ice_cold','Ice Cold','Complete 30 active days without a revenge event in a full analysis.','platinum',350,30,false),
 ('know_edge','Know Your Edge','Review 50 closed trades with one playbook.','gold',250,50,false),
 ('discipline_100','Master of Discipline','Follow your plan on at least 95 of your last 100 closed trade reviews.','platinum',1000,100,false),
 ('hidden_reflection','Second Look','Write a diary entry with a lesson and review a closed trade on the same day.','silver',75,1,true),
 ('hidden_reset','Quiet Strength','Write a lesson on a completed no-trade day.','silver',75,1,true),
 ('season_winter','Winter Reflection','Journal on ten days in one December–February season.','silver',100,10,false),
 ('season_spring','Spring Reflection','Journal on ten days in one March–May season.','silver',100,10,false),
 ('season_summer','Summer Reflection','Journal on ten days in one June–August season.','silver',100,10,false),
 ('season_fall','Autumn Reflection','Journal on ten days in one September–November season.','silver',100,10,false),
 ('all_four_seasons','All Four Seasons','Earn Winter, Spring, Summer, and Autumn Reflection.','platinum',500,4,false),
 ('risk_first','Risk First','Log 25 consecutive closed trades with a defined stop-loss.','gold',200,25,false),
 ('bounce_back','Bounce Back','Record a diary lesson on a losing day and follow your plan on your next reviewed trade.','silver',100,1,false)
) v(key,name,description,tier,xp,goal,secret)
ON CONFLICT(key) DO NOTHING;
