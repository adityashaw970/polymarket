import { polymarketAPI } from '../src/polymarket-api'

async function run() {
  console.log('--- Starting Polymarket API speed/connectivity test ---');
  try {
    const startLeaderboard = Date.now();
    console.log('Fetching leaderboard...');
    const leaderboard = await polymarketAPI.getLeaderboard({
      limit: 10,
      timePeriod: '30d',
      orderBy: 'pnl',
      category: 'OVERALL'
    });
    console.log(`Leaderboard fetched in ${Date.now() - startLeaderboard}ms. Found ${leaderboard.length} users.`);
    if (leaderboard.length === 0) {
      console.log('No leaderboard users found. Exiting.');
      return;
    }

    const firstUser = leaderboard[0];
    console.log(`Testing with user: ${firstUser.proxyWallet} (${firstUser.userUsername || 'no username'})`);

    const startUser = Date.now();
    const tasks = [
      { name: 'getTrades', fn: () => polymarketAPI.getTrades({ user: firstUser.proxyWallet, limit: 200 }) },
      { name: 'getPositions', fn: () => polymarketAPI.getPositions({ user: firstUser.proxyWallet, limit: 100 }) },
      { name: 'getTradedCount', fn: () => polymarketAPI.getTradedCount(firstUser.proxyWallet) },
      { name: 'getActivity (earliest)', fn: () => polymarketAPI.getActivity({ user: firstUser.proxyWallet, limit: 1, sortBy: 'timestamp', sortDirection: 'asc' }) },
      { name: 'getActivity (redeems)', fn: () => polymarketAPI.getActivity({ user: firstUser.proxyWallet, type: 'REDEEM', limit: 500, sortBy: 'timestamp', sortDirection: 'desc' }) },
      { name: 'getProfile', fn: () => polymarketAPI.getProfile(firstUser.proxyWallet) },
    ];

    for (const t of tasks) {
      const startT = Date.now();
      try {
        console.log(`Running ${t.name}...`);
        await t.fn();
        console.log(`  ${t.name} finished in ${Date.now() - startT}ms`);
      } catch (err: any) {
        console.error(`  ${t.name} failed in ${Date.now() - startT}ms: ${err.message}`);
      }
    }
    console.log(`Total single user fetch time: ${Date.now() - startUser}ms`);
  } catch (err: any) {
    console.error('Leaderboard test failed:', err);
  }
}

run();
