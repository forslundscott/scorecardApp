const express = require('express');
const router = express.Router();
const {pool} = require(`../db`)
const sql = require('mssql'); 
const Stripe = require('stripe');
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const functions = require('../helpers/functions')
const { checkAuthenticated, checkNotAuthenticated, authRole } = require('../middleware/authMiddleware')

router.get(['/newSeason'], async (req, res, next) => {
    try{
        let data = {
            page: `/newSeason`,
            user: req.user
            
        }
        res.render('index.ejs',{data: data})
    }catch(err){
        console.error('Error:', err)
    }
})
router.post('/addSeason', async (req, res, next) => {
    // Process form data here
    try{
        await pool.request()
        .input('seasonName',sql.VarChar, req.body.seasonName)
        .input('active', sql.Bit, req.body.active ? 1 : 0)
        .input('registrationOpen', sql.Bit, req.body.registrationOpen ? 1 : 0)
        .input('defaultPeriods',sql.Int, req.body.defaultPeriods)
        .input('millisPerPeriod',sql.Int, req.body.minutesPerPeriod*60000)
        .query(`
            IF NOT EXISTS (SELECT 1 FROM seasons WHERE seasonName = @seasonName)
            BEGIN
                insert into seasons (seasonName, active, registrationOpen,defaultPeriods,millisPerPeriod)
                values (@seasonName, @active, @registrationOpen, @defaultPeriods, @millisPerPeriod)
            END
            `)
        res.redirect(302,'/seasons')
    }catch(err){
        next(err)
    }
  });
router.use('/:seasonId/facilities', require('./fields'));
router.post(['/:seasonId/registration'], async (req, res, next) => {
    let data = {
            body: req.body,
            path: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
            user: req.user
        }
    
    try{
        // need to add transaction id from stripe session
        
        const session = await stripe.checkout.sessions.retrieve(req.body.sessionId)
        
        // throw new Error('test')
        data.metadata = session.metadata
        console.log(data)
        // const filteredKeys = Object.keys(req.body).filter(key => key.includes('leagueId'));
        // console.log(filteredKeys)

        let leaguesTeams = [];

    Object.keys(req.body).forEach(key => {
        if (key.includes('leagueId_')) {
            let remainingKey = key.replace('leagueId_', ''); // Remove 'leagueId_'
            
            // Find another key that contains the remaining part
            let matchingKey = Object.keys(req.body).find(k => k.includes(remainingKey) && k !== key);

            if (matchingKey) {
                leaguesTeams.push({
                    leagueId: remainingKey,
                    teamId: req.body[matchingKey]
                });
            }
        }
    });

    data.leaguesTeams = leaguesTeams

    const result = await pool.request()
            .input('seasonId', sql.Int, req.params.seasonId)
            .input('userId', sql.Int, req.user.id)
            .input('registrationTime', sql.BigInt, Date.now())
            .input('sessionId', sql.VarChar, session.id)
            .input('gateway', sql.VarChar, 'Stripe')
            .input('test', sql.Bit, !session.livemode)
            .query(`
                INSERT INTO seasonRegistrations (seasonId, registrationTime, userId, transactionId, gateway, test)
                OUTPUT INSERTED.registrationId
                VALUES (@seasonId, @registrationTime, @userId, @transactionId, @gateway, @test)
            `);

        const registrationId = result.recordset[0].registrationId;
        data.registrationId = registrationId
        console.log('Registration inserted, registrationId:', registrationId);


        for (const item of leaguesTeams) {
            await pool.request()
                .input('registrationId', sql.Int, registrationId)
                .input('userId', sql.Int, req.user.id)
                .input('leagueId', sql.VarChar, item.leagueId)
                .input('teamId', sql.VarChar, item.teamId)
                .input('seasonId', sql.Int, req.params.seasonId)
                .input('test', sql.Bit, !session.livemode)
                .query(`
                    INSERT INTO seasonRegistration_leagueTeam (registrationId, leagueId, teamId, userId, seasonId, test)
                    VALUES (@registrationId, @leagueId, @teamId, @userId, @seasonId, @test)
                `);
               
            
        }



        
        res.redirect(`/seasons/${req.params.seasonId}/registration`);
    }catch(err){
        // console.log(req)
        functions.failedQuery(data,err)
        console.error('Error:', err)
    }
})
router.get(['/:seasonId/registrations'],checkAuthenticated, async (req, res, next) => {
    try{
        let data = {
            page: `/season/registrations`,
            user: req.user,
            seasonId: req.params.seasonId
        }
        let result = await pool.request()
        .input('userId', sql.Int, data.user.id)
        .input('seasonId', sql.Int, req.params.seasonId)
        .query(`

            select l.leagueId, ls.seasonId,  l.name as leagueName, l.gender, l.color as leagueColor, l.shortName as leagueShortName, l.sport, l.dayOfWeek, l.giftCards
            from league_season as ls 
            left join leagues as l 
                on ls.leagueId = l.leagueId
            where ls.seasonId = @seasonId
           
            select * from seasons
            where seasonId = @seasonId;
            
            select srl.registrationId, srl.leagueId, srl.teamId, l.shortName as leagueShortName, t.shortName as teamShortName, t.fullName as teamFullName, u.firstName, u.lastName, u.gender, srl.shirtSize, sr.keeperColor
            ,CASE 
                WHEN srl.keeper = 1 THEN 'Yes'
                WHEN srl.keeper = 0 THEN 'No'
                ELSE NULL
            END AS keeper
            from seasonRegistration_leagueTeam as srl
            left join seasonRegistrations as sr on srl.registrationId=sr.registrationId
            left join leagues as l on srl.leagueId = l.leagueId
            left join teams as t on srl.teamId = t.teamId
            left join users as u on srl.userId = u.id
            where srl.seasonId = @seasonId
            and srl.test = 0
            `)
            data.leagues = result.recordsets[0]
            data.season = result.recordsets[1][0]
            data.leaguesAlreadyRegistered = result.recordsets[2]
            for(let league of data.leagues){
                result = await pool.request()
                .input('leagueId', sql.Int, league.leagueId)
                .input('seasonId', sql.Int, req.params.seasonId)
                .query(`
                        select t.teamId, t.fullName, t.shortName, t.abbreviation from seasonLeagueTeam as slt
                        left join teams as t on slt.teamId=t.teamId
                        where slt.leagueId = @leagueId
                        and slt.seasonId = @seasonId
                    
                        union all

                        select teamId, fullName, shortName, abbreviation from teams
                        where teamId = 1000000069
                    `)
                league.teams = result.recordset
                // console.log(league)
            }
            console.log(data.leagues[0])
        res.render('registrationsSite.ejs',{data: data})
    }catch(err){
        console.error('Error:', err)
    }
})
router.post(['/:seasonId/registration/team'],checkAuthenticated, async (req, res, next) => {
    try{
        let data = {
            page: `/season/register/team`,
            user: req.user,
            seasonId: req.params.seasonId
            
        }
        let result = await pool.request()
        .input('userId', sql.Int, data.user.id)
        .input('seasonId', sql.Int, req.params.seasonId)
        .query(`
            SELECT * from users
            WHERE ID = @userId;

            select l.leagueId, ls.seasonId,  l.name as leagueName, l.gender, l.color as leagueColor, l.shortName as leagueShortName, l.sport, l.dayOfWeek, l.giftCards 
            from league_season as ls 
            left join leagues as l 
                on ls.leagueId = l.leagueId
            where ls.seasonId = @seasonId
            and not exists (
                select 1 
                from seasonRegistration_leagueTeam as srl 
                where srl.userId = @userId 
                    and srl.leagueId = ls.leagueId
            );
            
            select * from seasons
            where seasonId = @seasonId;
            
            select srl.registrationId, srl.leagueId, srl.teamId, l.shortName as leagueShortName, t.shortName as teamShortName 
            from seasonRegistration_leagueTeam as srl
            left join leagues as l on srl.leagueId = l.leagueId
            left join teams as t on srl.teamId = t.id
            where srl.seasonId = @seasonId and srl.userId = @userId
            `)
            console.log('testing123')
            data.userAttributes = result.recordsets[0][0]
            data.userAttributes.dob = Number(data.userAttributes.dob)
            data.leagues = result.recordsets[1]
            data.season = result.recordsets[2][0]
            data.leaguesAlreadyRegistered = result.recordsets[3]
            console.log(data.leaguesAlreadyRegistered)
            data.userAttributes.allergies = data.userAttributes.allergies
            ? data.userAttributes.allergies.split(',').map(allergy => allergy.trim())
            : [];
            data.userAttributes.medicalConditions = data.userAttributes.medicalConditions
            ? data.userAttributes.medicalConditions.split(',').map(medical => medical.trim())
            : [];
            console.log(data.leagues)
            // data.userAttributes.medicalConditions = data.userAttributes.medicalConditions.split(',').map(medical => medical.trim())
            // console.log(data.userAttributes.allergies.split(',').map(allergy => allergy.trim()))
            for(let league of data.leagues){
                console.log(league.leagueId)
                result = await pool.request()
                .input('leagueId', sql.VarChar, `${league.leagueId}`)
                .input('seasonId', sql.Int, req.params.seasonId)
                .query(`
                    select slt.*
                        , t.fullName as teamFullName
                        , t.shortName as teamShortName
                        , t.abbreviation as teamAbbreviation
                        , t.color as teamColor
                        ,t.keeper as teamKeeper
                        ,t.captain as teamCaptain
                        , u.preferredName as captainPreferredName
                        , u.lastName as captainLastName 
                        from seasonLeagueTeam as slt
                        left join teams as t 
                            on slt.teamId=t.teamId
                        left join users as u 
                            on t.captain=u.ID
                    where 
                        slt.leagueId = @leagueId 
                        and slt.seasonId = @seasonId
                    `)
                league.teams = result.recordset
            }
            // console.log(data.leagues[0].teams)
            res.render('seasonRegistration.ejs',{data: data})
    }catch(err){
        console.error('Error:', err)
    }
})
router.get(['/:seasonId/registration/team'],checkAuthenticated, async (req, res, next) => {
    try{
        let data = {
            page: `/season/register/team`,
            user: req.user,
            seasonId: req.params.seasonId
            
        }

        let result = await pool.request()
        .input('userId', sql.Int, data.user.id)
        .input('seasonId', sql.Int, req.params.seasonId)
        .query(`
            SELECT * from users
            WHERE ID = @userId;

            select l.leagueId, ls.seasonId, l.name as leagueName, l.gender, l.color as leagueColor, l.shortName as leagueShortName, l.sport, l.dayOfWeek, l.giftCards, ls.teamDeposit, ls.captainRegistration 
            from league_season as ls 
            left join leagues as l 
                on ls.leagueId = l.leagueId
            where ls.seasonId = @seasonId
            order by l.dayOfWeek
            
            select * from seasons
            where seasonId = @seasonId;
            
            select srl.registrationId, srl.leagueId, srl.teamId, l.shortName as leagueShortName, t.shortName as teamShortName 
            from seasonRegistration_leagueTeam as srl
            left join leagues as l on srl.leagueId = l.leagueId
            left join teams as t on srl.teamId = t.teamId
            where srl.seasonId = @seasonId and srl.userId = @userId
            `)
            console.log('testing123')
            data.userAttributes = result.recordsets[0][0]
            data.userAttributes.dob = Number(data.userAttributes.dob)
            data.leagues = result.recordsets[1]
            data.season = result.recordsets[2][0]
            data.leaguesAlreadyRegistered = result.recordsets[3]
            console.log(data.leaguesAlreadyRegistered)
            data.userAttributes.allergies = data.userAttributes.allergies
            ? data.userAttributes.allergies.split(',').map(allergy => allergy.trim())
            : [];
            data.userAttributes.medicalConditions = data.userAttributes.medicalConditions
            ? data.userAttributes.medicalConditions.split(',').map(medical => medical.trim())
            : [];
            console.log(data.leagues)
            // data.userAttributes.medicalConditions = data.userAttributes.medicalConditions.split(',').map(medical => medical.trim())
            // console.log(data.userAttributes.allergies.split(',').map(allergy => allergy.trim()))
            for(let league of data.leagues){
                console.log(league.leagueId)
                result = await pool.request()
                .input('leagueId', sql.VarChar, `${league.leagueId}`)
                .input('seasonId', sql.Int, req.params.seasonId)
                .query(`
                    select slt.*
                        , t.fullName as teamFullName
                        , t.shortName as teamShortName
                        , t.abbreviation as teamAbbreviation
                        , t.color as teamColor
                        ,t.keeper as teamKeeper
                        ,t.captain as teamCaptain
                        , u.preferredName as captainPreferredName
                        , u.lastName as captainLastName 
                        from seasonLeagueTeam as slt
                        left join teams as t 
                            on slt.teamId=t.teamId
                        left join users as u 
                            on t.captain=u.ID
                    where 
                        slt.leagueId = @leagueId 
                        and slt.seasonId = @seasonId
                        
                    `)
                league.teams = result.recordset
            }
            console.log(await functions.checkWaiverFeeDue(req.user.id))
        res.render('teamRegistration.ejs',{data: data})
    }catch(err){
        console.error('Error:', err)
    }
})
router.get(['/:seasonId/registration'],checkAuthenticated, async (req, res, next) => {
    try{
        let data = {
            page: `/season/register`,
            user: req.user,
            seasonId: req.params.seasonId
            
        }
        let result = await pool.request()
        .input('userId', sql.Int, data.user.id)
        .input('seasonId', sql.Int, req.params.seasonId)
        .query(`
            SELECT * from users
            WHERE ID = @userId;

            select l.leagueId, ls.seasonId,  l.name as leagueName, l.gender, l.color as leagueColor, l.shortName as leagueShortName, l.sport, l.dayOfWeek, l.giftCards 
            from league_season as ls 
            left join leagues as l 
                on ls.leagueId = l.leagueId
            where ls.seasonId = @seasonId
            AND NOT EXISTS (
                SELECT 1
                FROM user_team ut
                WHERE ut.userId = @userId
                  AND ut.seasonId = ls.seasonId
                  AND ut.leagueId = ls.leagueId
          )
            order by l.dayOfWeek
            
            select * from seasons
            where seasonId = @seasonId;
            
            select 
                srl.leagueId, 
                srl.teamId, 
                l.shortName as leagueShortName, 
                t.shortName as teamShortName, 
                'Registered' as type
            from 
                seasonRegistration_leagueTeam as srl
            left join 
                leagues as l on srl.leagueId = l.leagueId
            left join 
                teams as t on srl.teamId = t.teamId
            where 
                srl.seasonId = @seasonId 
                and srl.userId = @userId
                and not exists (
                    select 1 
                    from user_team ut 
                    where 
                        ut.seasonId = srl.seasonId 
                        and ut.teamId = srl.teamId 
                        and ut.userId = srl.userId
                )
            union all
            select 
                ut.leagueId, 
                ut.teamId, 
                l.shortName as leagueShortName, 
                t.shortName as teamShortName, 
                'Rostered' as type
            from 
                user_team as ut
            left join 
                leagues as l on ut.leagueId = l.leagueId
            left join 
                teams as t on ut.teamId = t.teamId
            where 
                ut.seasonId = @seasonId 
                and ut.userId = @userId

            

            `)
            console.log('testing123')
            data.userAttributes = result.recordsets[0][0]
            data.userAttributes.dob = Number(data.userAttributes.dob)
            data.leagues = result.recordsets[1]
            data.season = result.recordsets[2][0]
            data.leaguesAlreadyRegistered = result.recordsets[3]
            console.log(data.leaguesAlreadyRegistered)
            data.userAttributes.allergies = data.userAttributes.allergies
            ? data.userAttributes.allergies.split(',').map(allergy => allergy.trim())
            : [];
            data.userAttributes.medicalConditions = data.userAttributes.medicalConditions
            ? data.userAttributes.medicalConditions.split(',').map(medical => medical.trim())
            : [];
            console.log(data.leagues)
            // data.userAttributes.medicalConditions = data.userAttributes.medicalConditions.split(',').map(medical => medical.trim())
            // console.log(data.userAttributes.allergies.split(',').map(allergy => allergy.trim()))
            for(let league of data.leagues){
                console.log(league.leagueId)
                result = await pool.request()
                .input('leagueId', sql.VarChar, `${league.leagueId}`)
                .input('seasonId', sql.Int, req.params.seasonId)
                .query(`
                    select slt.*
                        , t.fullName as teamFullName
                        , t.shortName as teamShortName
                        , t.abbreviation as teamAbbreviation
                        , t.color as teamColor
                        ,t.keeper as teamKeeper
                        ,t.captain as teamCaptain
                        , u.preferredName as captainPreferredName
                        , u.lastName as captainLastName 
                        from seasonLeagueTeam as slt
                        left join teams as t 
                            on slt.teamId=t.teamId
                        left join users as u 
                            on t.captain=u.ID
                    where 
                        slt.leagueId = @leagueId 
                        and slt.seasonId = @seasonId
                        and t.status = 'active'
                    `)
                league.teams = result.recordset
            }
            // console.log(data.leagues[0].teams)
        res.render('seasonRegistration.ejs',{data: data})
    }catch(err){
        console.error('Error:', err)
    }
})

router.get('/:seasonId/leagues/add', async (req, res) => {
    try {
        // const seasonId = req.params.seasonId;

        // Get the season
        const season = await pool.request()
        .input('seasonId', sql.Int, req.params.seasonId)
        .query(`
            SELECT seasonId, seasonName
            FROM seasons
            WHERE seasonId = @seasonId
        `);

        if (season.recordset.length === 0) {
            return res.status(404).send('Season not found');
        }

        // Get leagues not already associated with this season
        const leagues = await pool.request()
        .input('seasonId', sql.Int, req.params.seasonId)
        .query(`
            SELECT l.leagueId, l.name as leagueName, l.abbreviation
            FROM leagues l
            WHERE NOT EXISTS (
                SELECT 1
                FROM league_season ls
                WHERE ls.leagueId = l.leagueId
                AND ls.seasonId = @seasonId
            )
            ORDER BY l.name
        `);

        res.render('addSeasonLeague.ejs', {
            season: season.recordset[0],
            leagues: leagues.recordset
        });

    } catch (err) {
        console.error(err);
        res.status(500).send('Error loading leagues');
    }
});
router.post('/:seasonId/leagues/addExisting', async (req, res) => {
    try {
        const seasonId = req.params.seasonId;
        const leagueId = req.body.leagueId;

        await db.query(`
            IF NOT EXISTS (
                SELECT 1
                FROM league_season
                WHERE leagueId = @leagueId
                AND seasonId = @seasonId
            )
            BEGIN
                INSERT INTO league_season (leagueId, seasonId)
                VALUES (@leagueId, @seasonId)
            END
        `, {
            leagueId: leagueId,
            seasonId: seasonId
        });

        res.redirect(`/seasons/${seasonId}/leagues`);

    } catch (err) {
        console.error(err);
        res.status(500).send('Error adding league to season');
    }
});

router.post('/:seasonId/leagues/addNew', async (req, res) => {
    try {
        const seasonId = req.params.seasonId;
        const { leagueName, abbreviation, color } = req.body;

        // Insert the new league
        const result = await db.query(`
            INSERT INTO leagues (leagueName, abbreviation, color)
            OUTPUT INSERTED.leagueId
            VALUES (@leagueName, @abbreviation, @color)
        `, {
            leagueName: leagueName,
            abbreviation: abbreviation,
            color: color,
        });

        const leagueId = result.recordset[0].leagueId;

        // Associate the new league with the season
        await db.query(`
            INSERT INTO league_season (leagueId, seasonId)
            VALUES (@leagueId, @seasonId)
        `, {
            leagueId: leagueId,
            seasonId: seasonId
        });

        res.redirect(`/seasons/${seasonId}/leagues`);

    } catch (err) {
        console.error(err);
        res.status(500).send('Error creating league');
    }
});

router.get('/:seasonId/leagues/:leagueId/teams/:teamId/roster', async (req,res, next)=>{
    try{
        if (req.isAuthenticated()) {
            // console.log(req.user)
        }
        let data = {
            
            page: 'season/league/team/roster',
            user: req.user
        }
        const result = await pool.request()
        .input('teamId', sql.VarChar, req.params.teamId)
        .input('seasonId', sql.Int, req.params.seasonId)
        .input('leagueId', sql.Int, req.params.leagueId)
        .query(`
            select ut.userId, preferredName,lastName
            from user_team as ut
            LEFT join users as u on ut.userId=u.ID
            left join teams as t on ut.teamId=t.id
            where ut.teamId = @teamId
            and ut.seasonId = @seasonId
            and ut.leagueId = @leagueId
            order by preferredName
            `)        
        data.list = result.recordset
        res.render('index.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});
router.get('/:seasonId/leagues/:leagueId/teams/:teamId/editTeam', async (req,res, next)=>{
    try{
        let result = await pool.request()
        .input('teamId', sql.VarChar, req.params.teamId)
        .query(`
            SELECT * 
            from dbo.teams
            where teamId = @teamId
            `)        
        data.data = result.recordset[0]
        data.data.color = functions.getHexColor(data.data.color)
        result = await pool.request()
        .query(`select * from seasons where active = 1
        `)
        data.seasons = result.recordset
        result = await pool.request()
        .input('seasonId', sql.Int, data.data.seasonId)
        .query(`SELECT l.leagueId, ls.seasonId,  l.name as leagueName, l.gender, l.color as leagueColor, l.shortName as leagueShortName, l.sport, l.dayOfWeek, l.giftCards
            from league_season ls
            LEFT join leagues l on ls.leagueId=l.leagueId
            where seasonId = @seasonId
        `)
        data.leagues = result.recordset
        res.render('index.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});
router.get('/:seasonId/leagues/:leagueId/teams/:teamId', async (req,res, next)=>{
    try{
        if (req.isAuthenticated()) {
            // console.log(req.user)
        }
        let data = {
            
            page: 'season/league/teams/details',
            user: req.user
        }
        const result = await pool.request()
        .input('teamId', sql.VarChar, req.params.teamId)
        .query(`
            SELECT * 
            from dbo.teams
            where teamId = @teamId
            `)        
        data.data = result.recordset[0]
        res.render('index.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});
router.get('/:seasonId/leagues/:leagueId/teams', async (req,res, next)=>{
    try{
        if (req.isAuthenticated()) {
            // console.log(req.user)
        }
        let data = {
            
            page: 'season/league/teams',
            user: req.user
        }
        const result = await pool.request()
        .input('seasonId', sql.Int, req.params.seasonId)
        .input('leagueId', sql.Int, req.params.leagueId)
        .query(`
            select t.id, t.fullName, t.color, t.abbreviation, u.firstName + ' ' + u.lastName as captain, l.color as LeagueColor, t.teamId
            from seasonLeagueTeam as slt 
            LEFT join teams as t on slt.teamId=t.teamId
            left join leagues as l on slt.leagueId=l.leagueId
            LEFT join users as u on t.captain=u.ID
            where slt.seasonId = @seasonId
            and slt.leagueId = @leagueId
            ORDER by fullName
        `)
        data.teams = result.recordset
        res.render('index.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});
router.get('/:seasonId/leagues/:leagueId', async (req,res, next)=>{
    try{
        if (req.isAuthenticated()) {
            // console.log(req.user)
        }
        let data = {
            
            page: 'season/league/details',
            user: req.user
        }
        // const result = await pool.request()
        // .input('seasonId',sql.Int, req.params.seasonId)
        // .query(`
        //     select l.leagueId
        //     , ls.seasonId

        //     , l.name as leagueName
        //     , l.gender
        //     , l.color as leagueColor
        //     , l.shortName as leagueShortName
        //     , l.sport
        //     , l.dayOfWeek
        //     , l.giftCards
        //      from leagues as l
        //     left join league_season as ls on l.leagueId=ls.leagueId
        //     where seasonId = @seasonId
        // `)
        // data.leagues = result.recordset
        // console.log(data.leagues)
        res.render('index.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});
router.get('/:seasonId/leagues', async (req,res, next)=>{
    try{
        if (req.isAuthenticated()) {
            // console.log(req.user)
        }
        let data = {
            
            page: 'season/leagues',
            user: req.user
        }
        const result = await pool.request()
        .input('seasonId',sql.Int, req.params.seasonId)
        .query(`
            select l.leagueId
            , ls.seasonId
            , l.name as leagueName
            , l.gender
            , l.color as leagueColor
            , l.shortName as leagueShortName
            , l.sport
            , l.dayOfWeek
            , l.giftCards
             from leagues as l
            left join league_season as ls on l.leagueId=ls.leagueId
            where seasonId = @seasonId

            select * from seasons
            where seasonId = @seasonId
        `)
        data.leagues = result.recordsets[0]
        data.season = result.recordsets[1][0]
        console.log(data.season.seasonName)
        res.render('seasonLeagues.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});
router.get(['/:seasonId'], async (req, res, next) => {
    try{
        let data = {
            page: `season/details`,
            user: req.user
            
        }
        // const result = await pool.request()
        // .input('userId', sql.Int, data.user.id)
        // .query(`
        //     SELECT * from users
        //     WHERE ID = @userId;
        //     `)
        //     data.userAttributes = result.recordset[0]
        res.render('index.ejs',{data: data})
    }catch(err){
        console.error('Error:', err)
    }
})
router.get('/', async (req,res, next)=>{
    try{
        if (req.isAuthenticated()) {
            // console.log(req.user)
        }
        let data = {
            
            page: 'seasons',
            user: req.user
        }
        const request = pool.request()
        const result = await request.query(`select * from seasons
            order by active desc
        `)
        data.seasons = result.recordset
        res.render('index.ejs',{data: data}) 
    }catch(err){
        next(err)
    }
});

module.exports = router;
