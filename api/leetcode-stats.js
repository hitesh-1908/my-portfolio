/**
 * Serverless API Route: /api/leetcode-stats
 * Fetches live statistics from LeetCode's public GraphQL endpoint with a
 * secondary REST fallback. Caches live results for 30 minutes and avoids
 * CDN-caching fallback responses.
 */

const LEETCODE_USERNAME = 'Hitesh_Bhattad';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const CDN_CACHE_HEADER = 'public, s-maxage=1800, stale-while-revalidate=3600';
const FETCH_TIMEOUT_MS = 5000;

const BASELINE_DATA = {
  username: LEETCODE_USERNAME,
  totalSolved: 23,
  easySolved: 19,
  mediumSolved: 4,
  hardSolved: 0,
  streak: 6,
  maxStreak: 6,
  totalActiveDays: 15,
  platforms: [
    { name: 'LeetCode', active: true, solved: 23, url: `https://leetcode.com/u/${LEETCODE_USERNAME}/` },
    { name: 'GeeksforGeeks', active: false, statusText: 'Coming soon', solved: 0, url: 'https://www.geeksforgeeks.org/' }
  ]
};

let cachedData = {
  timestamp: 0,
  data: BASELINE_DATA
};

function buildPayload({ username, totalSolved, easySolved, mediumSolved, hardSolved, streak, maxStreak, totalActiveDays }) {
  return {
    username: username || LEETCODE_USERNAME,
    totalSolved,
    easySolved,
    mediumSolved,
    hardSolved,
    streak,
    maxStreak,
    totalActiveDays,
    platforms: [
      { name: 'LeetCode', active: true, solved: totalSolved, url: `https://leetcode.com/u/${LEETCODE_USERNAME}/` },
      { name: 'GeeksforGeeks', active: false, statusText: 'Coming soon', solved: 0, url: 'https://www.geeksforgeeks.org/' }
    ]
  };
}

function computeCalendarStats(submissionCalendar) {
  if (!submissionCalendar) return { streak: 0, maxStreak: 0, totalActiveDays: 0 };

  let calendarObj = submissionCalendar;
  if (typeof submissionCalendar === 'string') {
    try {
      calendarObj = JSON.parse(submissionCalendar);
    } catch {
      return { streak: 0, maxStreak: 0, totalActiveDays: 0 };
    }
  }

  if (!calendarObj || typeof calendarObj !== 'object') {
    return { streak: 0, maxStreak: 0, totalActiveDays: 0 };
  }

  const activeDays = new Set();
  for (const [ts, count] of Object.entries(calendarObj)) {
    const numTs = Number(ts);
    const numCount = Number(count);
    if (Number.isFinite(numTs) && numCount > 0) {
      activeDays.add(Math.floor(numTs / 86400));
    }
  }

  const today = Math.floor(Date.now() / 86400000);
  let cursor = activeDays.has(today) ? today : activeDays.has(today - 1) ? today - 1 : null;
  let streak = 0;

  while (cursor !== null && activeDays.has(cursor)) {
    streak += 1;
    cursor -= 1;
  }

  const sortedDays = Array.from(activeDays).sort((a, b) => a - b);
  let maxStreak = 0;
  let run = 0;
  let prevDay = null;
  for (const day of sortedDays) {
    run = prevDay !== null && day === prevDay + 1 ? run + 1 : 1;
    if (run > maxStreak) maxStreak = run;
    prevDay = day;
  }

  return {
    streak,
    maxStreak,
    totalActiveDays: activeDays.size
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFromGraphQL() {
  const graphqlQuery = {
    query: `
      query getUserProfile($username: String!) {
        matchedUser(username: $username) {
          username
          submitStatsGlobal {
            acSubmissionNum {
              difficulty
              count
              submissions
            }
          }
          userCalendar {
            activeYears
            streak
            totalActiveDays
            submissionCalendar
          }
        }
      }
    `,
    variables: { username: LEETCODE_USERNAME }
  };

  const response = await fetchWithTimeout('https://leetcode.com/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Referer': 'https://leetcode.com/'
    },
    body: JSON.stringify(graphqlQuery)
  });

  if (!response.ok) {
    throw new Error(`LeetCode GraphQL error: ${response.status} ${response.statusText}`);
  }

  const result = await response.json();
  if (Array.isArray(result?.errors) && result.errors.length > 0) {
    throw new Error(`LeetCode GraphQL returned errors: ${result.errors[0]?.message || 'unknown'}`);
  }

  const user = result?.data?.matchedUser;
  if (!user) {
    throw new Error('Matched user not found in LeetCode response');
  }

  const acStats = user.submitStatsGlobal?.acSubmissionNum || [];
  const allStat = acStats.find(s => s.difficulty === 'All');
  const easyStat = acStats.find(s => s.difficulty === 'Easy') || { count: 0 };
  const mediumStat = acStats.find(s => s.difficulty === 'Medium') || { count: 0 };
  const hardStat = acStats.find(s => s.difficulty === 'Hard') || { count: 0 };

  if (!allStat || typeof allStat.count !== 'number') {
    throw new Error('Invalid submission stats in LeetCode response');
  }

  const calendar = user.userCalendar || {};
  const calStats = computeCalendarStats(calendar.submissionCalendar);
  const currentStreak = calendar.streak ?? calStats.streak;
  return buildPayload({
    username: user.username || LEETCODE_USERNAME,
    totalSolved: allStat.count,
    easySolved: easyStat.count,
    mediumSolved: mediumStat.count,
    hardSolved: hardStat.count,
    streak: currentStreak,
    maxStreak: Math.max(calStats.maxStreak, currentStreak),
    totalActiveDays: calendar.totalActiveDays ?? calStats.totalActiveDays
  });
}

async function fetchFromFallbackApi() {
  const response = await fetchWithTimeout(
    `https://leetcode-api-faisalshohag.vercel.app/${encodeURIComponent(LEETCODE_USERNAME)}`,
    {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; PortfolioStatsBot/1.0)'
      }
    }
  );

  if (!response.ok) {
    throw new Error(`Fallback LeetCode API error: ${response.status} ${response.statusText}`);
  }

  const result = await response.json();
  if (typeof result?.totalSolved !== 'number') {
    throw new Error('Invalid payload from fallback LeetCode API');
  }

  const calendarStats = computeCalendarStats(result.submissionCalendar);
  const currentStreak = typeof result.streak === 'number' ? result.streak : calendarStats.streak;
  return buildPayload({
    username: LEETCODE_USERNAME,
    totalSolved: result.totalSolved,
    easySolved: result.easySolved ?? 0,
    mediumSolved: result.mediumSolved ?? 0,
    hardSolved: result.hardSolved ?? 0,
    streak: currentStreak,
    maxStreak: Math.max(typeof result.maxStreak === 'number' ? result.maxStreak : 0, calendarStats.maxStreak, currentStreak),
    totalActiveDays: typeof result.totalActiveDays === 'number' ? result.totalActiveDays : calendarStats.totalActiveDays
  });
}

export default async function handler(req, res) {
  if (res && res.setHeader) {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  if (req && req.method === 'OPTIONS') {
    if (res && res.status) return res.status(200).end();
    return;
  }

  const now = Date.now();
  if (cachedData.timestamp > 0 && now - cachedData.timestamp < CACHE_TTL_MS && cachedData.data) {
    const responseBody = {
      source: 'cache',
      updatedAt: new Date(cachedData.timestamp).toISOString(),
      ...cachedData.data
    };
    if (res && res.setHeader) res.setHeader('Cache-Control', CDN_CACHE_HEADER);
    if (res && res.json) return res.status(200).json(responseBody);
    return responseBody;
  }

  let payload = null;

  try {
    payload = await fetchFromGraphQL();
  } catch (err) {
    console.warn('Primary LeetCode GraphQL fetch failed:', err.message);
    try {
      payload = await fetchFromFallbackApi();
    } catch (fallbackErr) {
      console.error('Secondary LeetCode API fetch failed:', fallbackErr.message);
    }
  }

  if (payload) {
    cachedData = {
      timestamp: now,
      data: payload
    };

    const responseBody = {
      source: 'live',
      updatedAt: new Date(now).toISOString(),
      ...payload
    };

    if (res && res.setHeader) res.setHeader('Cache-Control', CDN_CACHE_HEADER);
    if (res && res.json) return res.status(200).json(responseBody);
    return responseBody;
  }

  // Do not CDN-cache fallback responses so subsequent requests retry live promptly.
  if (res && res.setHeader) res.setHeader('Cache-Control', 'no-store');
  const fallbackBody = {
    source: 'fallback',
    updatedAt: cachedData.timestamp > 0 ? new Date(cachedData.timestamp).toISOString() : null,
    ...cachedData.data
  };

  if (res && res.json) return res.status(200).json(fallbackBody);
  return fallbackBody;
}
