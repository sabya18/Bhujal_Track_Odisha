const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// --- Cookie Parser Helper ---
function getCookie(req, name) {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(';');
  for (let i = 0; i < cookies.length; i++) {
    const parts = cookies[i].split('=');
    const key = parts[0].trim();
    if (key === name) {
      return parts[1] ? decodeURIComponent(parts[1]) : '';
    }
  }
  return null;
}

// --- PostgreSQL Database Config ---
const { Pool } = require('pg');
const pgPool = new Pool(
  process.env.DATABASE_URL ? {
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  } : {
    host: 'localhost',
    user: 'postgres',
    password: '1234',
    database: 'bhujal_monitor',
    port: 5432,
    max: 40,
    idleTimeoutMillis: 30000
  }
);

let isLoaded = false;
let loadError = null;

// Baseline status lookup dictionary from wells.json
const baselineStatusMap = {};
try {
  const bPath = path.join(__dirname, 'public', 'data', 'wells.json');
  if (fs.existsSync(bPath)) {
    const bData = JSON.parse(fs.readFileSync(bPath, 'utf8'));
    bData.forEach(w => {
      if (w.well_number) {
        baselineStatusMap[w.well_number] = w.remarks || 'Active';
      }
    });
  }
} catch (e) {
  console.warn("Could not load baselineStatusMap:", e.message);
}

// Test database connection & auto-initialize tables and default users on startup
async function initDB() {
  try {
    await pgPool.query('SELECT 1');
    isLoaded = true;
    loadError = null;
    console.log("PostgreSQL database connected successfully.");

    // 1. Create app_users table
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS app_users (
        username VARCHAR(50) PRIMARY KEY,
        password VARCHAR(255) NOT NULL,
        role VARCHAR(20) DEFAULT 'division',
        division VARCHAR(100) DEFAULT 'ALL'
      );
    `);

    // 2. Insert default admin & division users
    const defaultUsers = [
      ['admin', 'admin_password_2026', 'admin', 'ALL'],
      ['gwd_officer', 'gwd_password_2026', 'admin', 'ALL'],
      ['admin_cuttack', 'cuttack_pass_99', 'division', 'CUTTACK DIVISION'],
      ['cuttack_div', 'cuttack2026', 'division', 'CUTTACK DIVISION'],
      ['balasore_div', 'balasore2026', 'division', 'BARIPADA DIVISION'],
      ['baripada_div', 'balasore2026', 'division', 'BARIPADA DIVISION'],
      ['berhampur_div', 'berhampur2026', 'division', 'BERHAMPUR DIVISION'],
      ['sambalpur_div', 'sambalpur2026', 'division', 'SAMBALPUR DIVISION'],
      ['bolangir_div', 'bolangir2026', 'division', 'BOLANGIR DIVISION'],
      ['koraput_div', 'koraput2026', 'division', 'KORAPUT DIVISION'],
      ['bhawanipatna_div', 'bhawanipatna2026', 'division', 'BHAWANIPATNA DIVISION'],
      ['angul_div', 'angul2026', 'division', 'ANGUL DIVISION'],
      ['rs_div', 'rsdiv2026', 'division', 'RS DIVISION'],
      ['ad_hp_div', 'adhp2026', 'division', 'AD HP DIVISION'],
      ['phulbani_div', 'phulbani2026', 'division', 'PHULBANI DIVISION'],
      ['rayagada_div', 'rayagada_2026', 'division', 'RAYAGADA DIVISION'],
      ['gwd_odisha', 'PASSWORD_2026', 'admin', 'ALL'],
    ];

    for (const [u, p, r, d] of defaultUsers) {
      await pgPool.query(`
        INSERT INTO app_users (username, password, role, division)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (username) DO UPDATE
        SET password = EXCLUDED.password, role = EXCLUDED.role, division = EXCLUDED.division;
      `, [u, p, r, d]);
    }

    // 3. Create wells table
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS wells (
        well_number VARCHAR(50) PRIMARY KEY,
        sl_no INTEGER,
        sheet VARCHAR(100),
        district VARCHAR(100),
        block VARCHAR(150),
        location TEXT,
        well_type VARCHAR(20),
        lat_raw VARCHAR(50),
        lon_raw VARCHAR(50),
        lat DOUBLE PRECISION,
        lon DOUBLE PRECISION,
        depth VARCHAR(50),
        parapet_height DOUBLE PRECISION DEFAULT 0.0,
        msl VARCHAR(50),
        rl VARCHAR(50),
        remarks VARCHAR(100) DEFAULT 'Active'
      );
    `);

    // Add missing columns if table already existed
    await pgPool.query(`ALTER TABLE wells ADD COLUMN IF NOT EXISTS sl_no INTEGER;`);
    await pgPool.query(`ALTER TABLE wells ADD COLUMN IF NOT EXISTS remarks VARCHAR(100) DEFAULT 'Active';`);

    // 4. Create visits table
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS visits (
        id SERIAL PRIMARY KEY,
        well_number VARCHAR(50) REFERENCES wells(well_number) ON DELETE CASCADE,
        season_key VARCHAR(50) NOT NULL,
        date VARCHAR(50),
        dtgwl_bmp DOUBLE PRECISION,
        dtgwl_mbgl DOUBLE PRECISION,
        remarks TEXT,
        UNIQUE(well_number, season_key)
      );
    `);

    // 5. Seed & Sync baseline wells from wells.json
    const wellsJsonPath = path.join(__dirname, 'public', 'data', 'wells.json');
    if (fs.existsSync(wellsJsonPath)) {
      const wellsData = JSON.parse(fs.readFileSync(wellsJsonPath, 'utf8'));
      console.log(`Syncing ${wellsData.length} baseline wells into PostgreSQL...`);
      for (const w of wellsData) {
        const latVal = w.lat ?? w.latitude ?? null;
        const lonVal = w.lon ?? w.longitude ?? null;
        const slNoVal = w.sl_no ? parseInt(w.sl_no, 10) : null;
        const baselineRemarks = w.remarks || 'Active';
        await pgPool.query(`
          INSERT INTO wells (well_number, sl_no, sheet, district, block, location, well_type, lat_raw, lon_raw, lat, lon, depth, parapet_height, msl, rl, remarks)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
          ON CONFLICT (well_number) DO UPDATE
          SET sl_no = EXCLUDED.sl_no, remarks = EXCLUDED.remarks, district = EXCLUDED.district, block = EXCLUDED.block;
        `, [
          w.well_number,
          slNoVal,
          w.sheet || '',
          w.district || '',
          w.block || '',
          w.location || '',
          w.well_type || 'DW',
          w.lat_raw || String(latVal || ''),
          w.lon_raw || String(lonVal || ''),
          latVal ? parseFloat(latVal) : null,
          lonVal ? parseFloat(lonVal) : null,
          w.depth || '',
          w.parapet_height ? parseFloat(w.parapet_height) : 0.0,
          (w.msl !== undefined && w.msl !== null && w.msl !== '') ? w.msl : null,
          (w.rl !== undefined && w.rl !== null && w.rl !== '') ? w.rl : null,
          baselineRemarks
        ]);
        await pgPool.query(`UPDATE wells SET sl_no = $1, remarks = $2 WHERE well_number = $3;`, [slNoVal, baselineRemarks, w.well_number]);
      }
      console.log("Baseline wells & status remarks synced successfully into PostgreSQL!");
    }

    // NOTE: Mid/Post monsoon data is now preserved — do NOT delete ingested records on startup.

    console.log("Database tables & default users initialized successfully.");
  } catch (err) {
    loadError = err.message;
    console.error("Failed to connect or initialize PostgreSQL:", err);
  }
}
initDB();

// Active session tracking & stateless HMAC verification so sessions survive Render restarts
const activeSessions = new Map();
const SESSION_SECRET = process.env.SESSION_SECRET || 'gwd_odisha_super_secret_key_2026';

function createSessionToken(user) {
  const payload = {
    u: user.username,
    r: user.role || 'division',
    d: user.division || 'ALL',
    t: Date.now()
  };
  const str = Buffer.from(JSON.stringify(payload)).toString('base64');
  const hmac = require('crypto').createHmac('sha256', SESSION_SECRET).update(str).digest('hex');
  return `gwd_${str}.${hmac}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.startsWith('gwd_')) return null;
  const raw = token.substring(4);
  const dotIdx = raw.indexOf('.');
  if (dotIdx === -1) {
    return activeSessions.get(token) || null;
  }
  const str = raw.substring(0, dotIdx);
  const sig = raw.substring(dotIdx + 1);
  const expectedSig = require('crypto').createHmac('sha256', SESSION_SECRET).update(str).digest('hex');
  if (sig !== expectedSig) return null;
  try {
    const payload = JSON.parse(Buffer.from(str, 'base64').toString('utf8'));
    // 30 days validity
    if (Date.now() - payload.t > 30 * 24 * 60 * 60 * 1000) return null;
    return {
      username: payload.u,
      role: payload.r,
      division: payload.d
    };
  } catch (e) {
    return null;
  }
}

// --- Auth Middleware ---
function authMiddleware(req, res, next) {
  let token = getCookie(req, 'gwd_session_token');
  if (!token && req.headers.authorization) {
    const authHeader = req.headers.authorization;
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    }
  }

  const user = verifySessionToken(token);
  if (user) {
    req.user = user;
    return next();
  }
  
  if (req.originalUrl.startsWith('/api/')) {
    return res.status(401).json({ error: "Unauthorized. Please log in." });
  }
  res.redirect('/login.html');
}

// --- Route Protection Configuration ---
// Render & System Health Check Probe Endpoint
app.get('/health', async (req, res) => {
  let wellsCount = null;
  let visitsCount = null;
  let queryErr = null;
  try {
    const wRes = await pgPool.query('SELECT COUNT(*) FROM wells');
    const vRes = await pgPool.query('SELECT COUNT(*) FROM visits');
    wellsCount = parseInt(wRes.rows[0].count, 10);
    visitsCount = parseInt(vRes.rows[0].count, 10);
  } catch (e) {
    queryErr = e.message;
  }
  res.status(200).json({
    status: 'ok',
    dbLoaded: isLoaded,
    dbError: loadError || queryErr,
    wellsCount,
    visitsCount,
    timestamp: new Date().toISOString()
  });
});

// Serve login page and static baseline resources publicly
app.get('/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/styles.css', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'styles.css'));
});
app.get('/icon-512.png', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'icon-512.png'));
});
app.get('/logo.png', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'logo.png'));
});
app.get('/xlsx.full.min.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'xlsx.full.min.js'));
});
app.get('/wells_initial.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'wells_initial.js'));
});
app.get('/manifest.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'manifest.json'));
});
app.get('/sw.js', (req, res) => {
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});
app.get('/app.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'app.js'));
});

const defaultUsersMap = {
  'admin': { password: 'admin_password_2026', role: 'admin', division: 'ALL' },
  'gwd_officer': { password: 'gwd_password_2026', role: 'admin', division: 'ALL' },
  'admin_cuttack': { password: 'cuttack_pass_99', role: 'division', division: 'CUTTACK DIVISION' },
  'cuttack_div': { password: 'cuttack2026', role: 'division', division: 'CUTTACK DIVISION' },
  'balasore_div': { password: 'balasore2026', role: 'division', division: 'BARIPADA DIVISION' },
  'baripada_div': { password: 'balasore2026', role: 'division', division: 'BARIPADA DIVISION' },
  'berhampur_div': { password: 'berhampur2026', role: 'division', division: 'BERHAMPUR DIVISION' },
  'sambalpur_div': { password: 'sambalpur2026', role: 'division', division: 'SAMBALPUR DIVISION' },
  'bolangir_div': { password: 'bolangir2026', role: 'division', division: 'BOLANGIR DIVISION' },
  'koraput_div': { password: 'koraput2026', role: 'division', division: 'KORAPUT DIVISION' },
  'bhawanipatna_div': { password: 'bhawanipatna2026', role: 'division', division: 'BHAWANIPATNA DIVISION' },
  'angul_div': { password: 'angul2026', role: 'division', division: 'ANGUL DIVISION' },
  'rs_div': { password: 'rsdiv2026', role: 'division', division: 'RS DIVISION' },
  'ad_hp_div': { password: 'adhp2026', role: 'division', division: 'AD HP DIVISION' },
  'phulbani_div': { password: 'phulbani2026', role: 'division', division: 'PHULBANI DIVISION' },
  'rayagada_div': { password: 'rayagada_2026', role: 'division', division: 'RAYAGADA DIVISION' },
  'gwd_odisha': { password: 'PASSWORD_2026', role: 'admin', division: 'ALL' },
};

// Auth check API
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ message: "Missing username or password" });
  }

  const trimmedUser = String(username).trim().toLowerCase();
  const rawPass = String(password);
  const trimmedPass = rawPass.trim();
  const defaultUser = defaultUsersMap[trimmedUser];

  let authenticatedUser = null;

  try {
    const dbResult = await pgPool.query(
      'SELECT username, password, role, division FROM app_users WHERE LOWER(username) = LOWER($1)',
      [trimmedUser]
    );
    
    if (dbResult.rows.length > 0) {
      const u = dbResult.rows[0];
      if (u.password === rawPass || u.password === trimmedPass) {
        authenticatedUser = {
          username: u.username,
          role: u.role || 'division',
          division: u.division || 'ALL'
        };
      }
    }
  } catch (err) {
    console.warn("Database login check fallback:", err.message);
  }

  // Fallback to default user authentication
  if (!authenticatedUser && defaultUser) {
    if (defaultUser.password === rawPass || defaultUser.password === trimmedPass) {
      authenticatedUser = {
        username: trimmedUser,
        role: defaultUser.role,
        division: defaultUser.division
      };
    }
  }

  if (authenticatedUser) {
    const token = createSessionToken(authenticatedUser);
    activeSessions.set(token, authenticatedUser);

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const cookieFlags = `Max-Age=${30 * 24 * 60 * 60}; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', `gwd_session_token=${token}; ${cookieFlags}`);

    return res.json({ 
      success: true, 
      username: authenticatedUser.username, 
      role: authenticatedUser.role, 
      division: authenticatedUser.division, 
      token: token 
    });
  }

  res.status(401).json({ message: "Invalid username or password" });
});

app.post('/api/logout', (req, res) => {
  const token = getCookie(req, 'gwd_session_token');
  if (token) {
    activeSessions.delete(token);
  }
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `gwd_session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`);
  res.json({ success: true });
});

// Protect the main page and index.html
app.get(['/', '/index.html'], (req, res) => {
  let token = getCookie(req, 'gwd_session_token');
  if (!token && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.substring(7);
  }
  const user = verifySessionToken(token);
  if (user) {
    req.user = user;
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Serve static data folder and uploaded photos without redirect loops
app.use('/data', express.static(path.join(__dirname, 'public', 'data')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Protect API endpoints
app.use('/api', (req, res, next) => {
  if (req.path === '/login' || req.path === '/logout') {
    return next();
  }
  authMiddleware(req, res, next);
});

// Serve main public files for authenticated users with cache-invalidation headers
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));


const UPLOADS_DIR = path.join(__dirname, 'uploads');

// API: Get status/loaded info
app.get('/api/status', async (req, res) => {
  try {
    const countRes = await pgPool.query('SELECT count(*) FROM wells');
    res.json({
      loaded: isLoaded,
      error: loadError,
      totalWells: parseInt(countRes.rows[0].count, 10)
    });
  } catch (err) {
    res.json({
      loaded: false,
      error: err.message,
      totalWells: 0
    });
  }
});

// API: Get all historical visits (for charts and trend plotting)
app.get('/api/visits/history', async (req, res) => {
  try {
    const dbResult = await pgPool.query(`
      SELECT well_number, season_key, date, dtgwl_mbgl, remarks
      FROM visits
    `);
    
    const historyMap = {};
    dbResult.rows.forEach(row => {
      const wNum = row.well_number;
      if (!historyMap[wNum]) {
        historyMap[wNum] = {};
      }
      historyMap[wNum][row.season_key] = {
        date: row.date,
        value: row.dtgwl_mbgl,
        remarks: row.remarks || ''
      };
    });
    
    res.json(historyMap);
  } catch (err) {
    console.error("Failed to query visits history from PostgreSQL:", err);
    res.status(500).json({ error: err.message });
  }
});

// API: Get year-wise average groundwater level data by District
app.get('/api/stats/district/yearly', async (req, res) => {
  try {
    const dbResult = await pgPool.query(`
      SELECT 
        w.district,
        SPLIT_PART(v.season_key, '_', 1) as year,
        ROUND(AVG(v.dtgwl_mbgl)::numeric, 2) as avg_mbgl,
        COUNT(v.id) as measurement_count
      FROM wells w
      JOIN visits v ON w.well_number = v.well_number
      WHERE v.dtgwl_mbgl IS NOT NULL
      GROUP BY w.district, year
      ORDER BY w.district, year;
    `);
    res.json(dbResult.rows);
  } catch (err) {
    console.error("Failed to query district yearly averages:", err);
    res.status(500).json({ error: err.message });
  }
});

// API: Get year-wise average groundwater level data by Block
app.get('/api/stats/block/yearly', async (req, res) => {
  try {
    const dbResult = await pgPool.query(`
      SELECT 
        w.district,
        w.block,
        SPLIT_PART(v.season_key, '_', 1) as year,
        ROUND(AVG(v.dtgwl_mbgl)::numeric, 2) as avg_mbgl,
        COUNT(v.id) as measurement_count
      FROM wells w
      JOIN visits v ON w.well_number = v.well_number
      WHERE v.dtgwl_mbgl IS NOT NULL
      GROUP BY w.district, w.block, year
      ORDER BY w.district, w.block, year;
    `);
    res.json(dbResult.rows);
  } catch (err) {
    console.error("Failed to query block yearly averages:", err);
    res.status(500).json({ error: err.message });
  }
});

// API: Get yearly total & seasonal rainfall stats by District or Block
app.get('/api/stats/rainfall/yearly', (req, res) => {
  const { district, block } = req.query;
  const rainfallPath = path.join(__dirname, 'public', 'data', 'rainfall_data.json');
  
  if (!fs.existsSync(rainfallPath)) {
    return res.status(404).json({ error: "Rainfall dataset not found." });
  }
  
  try {
    const rainfallData = JSON.parse(fs.readFileSync(rainfallPath, 'utf8'));
    let dataMap = null;
    let locationName = '';
    let scopeType = '';
    
    if (block) {
      scopeType = 'Block';
      locationName = block;
      // Search in blocks
      const normBlock = block.trim().toLowerCase();
      for (const bKey of Object.keys(rainfallData.blocks || {})) {
        if (bKey.toLowerCase() === normBlock || normBlock.includes(bKey.toLowerCase()) || bKey.toLowerCase().includes(normBlock)) {
          dataMap = rainfallData.blocks[bKey];
          locationName = bKey;
          break;
        }
      }
    }
    
    if (!dataMap && district) {
      scopeType = 'District';
      locationName = district;
      // Search in districts
      const normDist = district.trim().toLowerCase();
      for (const dKey of Object.keys(rainfallData.districts || {})) {
        if (dKey.toLowerCase() === normDist || normDist.includes(dKey.toLowerCase()) || dKey.toLowerCase().includes(normDist)) {
          dataMap = rainfallData.districts[dKey];
          locationName = dKey;
          break;
        }
      }
    }
    
    if (!dataMap) {
      // Default to overall Cuttack district if unassigned
      dataMap = rainfallData.districts['Cuttack'] || {};
      locationName = district || block || 'Cuttack';
      scopeType = scopeType || 'District';
    }
    
    // Group seasonal rainfall by calendar year
    const yearlyBreakdown = {};
    const seasonsList = ['PreMon', 'MidMon', 'PostMon', 'Winter'];
    
    Object.keys(dataMap).forEach(key => {
      const parts = key.split('_');
      if (parts.length === 2) {
        const year = parts[0];
        const season = parts[1];
        if (!yearlyBreakdown[year]) {
          yearlyBreakdown[year] = { PreMon: 0, MidMon: 0, PostMon: 0, Winter: 0, annualTotal: 0 };
        }
        const val = parseFloat(dataMap[key]) || 0;
        yearlyBreakdown[year][season] = val;
      }
    });
    
    // Compute annual totals & multi-year average
    const yearlyList = [];
    let grandTotal = 0;
    let yearCount = 0;
    
    Object.keys(yearlyBreakdown).sort().forEach(yr => {
      const b = yearlyBreakdown[yr];
      const annualTotal = b.PreMon + b.MidMon + b.PostMon + b.Winter;
      b.annualTotal = annualTotal;
      grandTotal += annualTotal;
      yearCount++;
      yearlyList.push({
        year: yr,
        preMonsoon: b.PreMon,
        monsoon: b.MidMon,
        postMonsoon: b.PostMon,
        winter: b.Winter,
        annualTotalRainfallMm: annualTotal
      });
    });
    
    const averageAnnualRainfallMm = yearCount > 0 ? Math.round((grandTotal / yearCount) * 10) / 10 : 0;
    
    res.json({
      location: locationName,
      scope: scopeType,
      averageAnnualRainfallMm: averageAnnualRainfallMm,
      totalYearsRecorded: yearCount,
      yearlyData: yearlyList
    });
  } catch (err) {
    console.error("Error computing yearly rainfall stats:", err);
    res.status(500).json({ error: err.message });
  }
});

// API: Get all wells (supports optional season/year filters)
app.get('/api/wells', async (req, res) => {
  const year = req.query.year || '2026';
  const season = req.query.season || 'PreMon';
  
  let seasonCode = season;
  if (season.toLowerCase().includes('pre')) seasonCode = 'PreMon';
  else if (season.toLowerCase().includes('mid') || season.toLowerCase().includes('mon')) seasonCode = 'MidMon';
  else if (season.toLowerCase().includes('post')) seasonCode = 'PostMon';
  else if (season.toLowerCase().includes('winter')) seasonCode = 'Winter';
  
  const seasonKey = `${year}_${seasonCode}`;
  
  try {
    const dbResult = await pgPool.query(`
      SELECT 
        w.well_number, w.sl_no, w.sheet, w.district, w.block, w.location, w.well_type,
        w.lat_raw, w.lon_raw, w.lat, w.lon, w.depth, w.parapet_height, w.msl, w.rl, w.remarks AS well_remarks,
        v.date, v.dtgwl_bmp, v.dtgwl_mbgl, v.remarks AS visit_remarks
      FROM wells w
      LEFT JOIN visits v ON w.well_number = v.well_number AND v.season_key = $1;
    `, [seasonKey]);
    
    const enrichedWells = dbResult.rows.map((row, idx) => {
      const photoPath = path.join(UPLOADS_DIR, `${row.well_number}.jpg`);
      const hasPhoto = fs.existsSync(photoPath);
      return {
        sheet: row.sheet || '',
        row_idx: idx + 1,
        sl_no: row.sl_no ? row.sl_no.toString() : (idx + 1).toString(),
        district: row.district || '',
        block: row.block || '',
        location: row.location || '',
        well_type: row.well_type || 'DW',
        well_number: row.well_number,
        lat_raw: row.lat_raw || '',
        lon_raw: row.lon_raw || '',
        lat: row.lat,
        lon: row.lon,
        date: row.date || null,
        depth: row.depth || '',
        parapet_height: row.parapet_height || 0.0,
        dtgwl_bmp: row.dtgwl_bmp,
        dtgwl_mbgl: row.dtgwl_mbgl,
        remarks: (row.well_remarks && row.well_remarks.trim() !== '') ? row.well_remarks : (baselineStatusMap[row.well_number] || 'Active'),
        visit_remarks: row.visit_remarks || '',
        msl: row.msl,
        rl: row.rl,
        photoUrl: hasPhoto ? `/uploads/${row.well_number}.jpg` : null
      };
    });
    
    res.json(enrichedWells);
  } catch (err) {
    console.error("Failed to query wells from PostgreSQL:", err);
    res.status(500).json({ error: "Failed to read database: " + err.message });
  }
});

// API: Force reload/re-migrate data from Excel baseline
app.post('/api/wells/reload', async (req, res) => {
  isLoaded = false;
  try {
    const pythonCmd = process.platform === 'win32' ? 'py' : 'python3';
    execFile(pythonCmd, ['migrate_to_postgres.py'], { cwd: __dirname }, async (error, stdout, stderr) => {
      if (error) {
        loadError = error.message;
        return res.status(500).json({ error: "Reload failed: " + error.message });
      }
      await initDB();
      res.json({ success: true, message: "Database reloaded from Excel baseline." });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper: Infer season code based on Date of visit
function inferSeasonKeyFromDate(dateStr) {
  if (!dateStr) return "2026_PreMon";
  const raw = String(dateStr).trim();
  let month = NaN;
  let year = NaN;

  // Handle Excel serial date (e.g. 46337)
  if (/^\d{5}$/.test(raw)) {
    const serial = parseInt(raw, 10);
    const jsDate = new Date(Math.round((serial - 25569) * 86400 * 1000));
    if (!isNaN(jsDate.getTime())) {
      month = jsDate.getUTCMonth() + 1;
      year = jsDate.getUTCFullYear();
    }
  } else {
    const parts = raw.split(/[.\-\/]/);
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        // YYYY-MM-DD
        year = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
      } else {
        // DD-MM-YYYY / DD.MM.YYYY / DD/MM/YYYY
        month = parseInt(parts[1], 10);
        year = parseInt(parts[2], 10);
      }
    }
  }

  if (isNaN(month) || isNaN(year)) return "2026_PreMon";

  let season = "PreMon";
  if (month === 12 || month === 1 || month === 2) {
    season = "Winter";
  } else if (month >= 3 && month <= 5) {
    season = "PreMon";
  } else if (month >= 6 && month <= 9) {
    season = "MidMon";
  } else if (month >= 10 && month <= 11) {
    season = "PostMon";
  }

  return `${year}_${season}`;
}

// API: Update or Insert groundwater level measurements
app.post('/api/wells/update', async (req, res) => {
  const { date, bmp, mbgl, parapet, well_number, lat, lon, district, block, location, well_type, season_key, msl, remarks } = req.body;
  
  if (!well_number) {
    return res.status(400).json({ error: "Missing well_number parameter" });
  }
  
  const formattedWellNum = well_number.trim().toUpperCase();
  const pHeight = parapet !== undefined && parapet !== null && parapet !== '' ? parseFloat(parapet) : 0.0;
  const mslVal = msl !== undefined && msl !== null && msl !== '' ? parseFloat(msl) : null;
  const latVal = lat !== undefined && lat !== null && lat !== '' ? parseFloat(lat) : null;
  const lonVal = lon !== undefined && lon !== null && lon !== '' ? parseFloat(lon) : null;

  try {
    // 1. Ensure well exists or update well master info in PostgreSQL if DB is available
    if (pgPool) {
      const wellExists = await pgPool.query(`SELECT well_number FROM wells WHERE well_number = $1`, [formattedWellNum]);
      if (wellExists.rows.length === 0) {
        // Insert new well
        await pgPool.query(
          `INSERT INTO wells (well_number, district, block, location, well_type, lat, lon, lat_raw, lon_raw, parapet_height, msl_elevation)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            formattedWellNum,
            district || 'ALL',
            block || 'ALL',
            location || formattedWellNum,
            well_type || 'DW',
            latVal,
            lonVal,
            latVal ? latVal.toString() : '',
            lonVal ? lonVal.toString() : '',
            pHeight,
            mslVal
          ]
        );
      } else {
        // Update existing well details
        if (latVal !== null && lonVal !== null) {
          await pgPool.query(
            `UPDATE wells 
             SET lat = $1, lon = $2, lat_raw = $3, lon_raw = $4, parapet_height = $5, msl_elevation = COALESCE($6, msl_elevation)
             WHERE well_number = $7`,
            [latVal, lonVal, latVal.toString(), lonVal.toString(), pHeight, mslVal, formattedWellNum]
          );
        } else if (parapet !== undefined && parapet !== null && parapet !== '') {
          await pgPool.query(
            `UPDATE wells SET parapet_height = $1, msl_elevation = COALESCE($2, msl_elevation) WHERE well_number = $3`,
            [pHeight, mslVal, formattedWellNum]
          );
        }
      }

      // 2. Insert or update the visit measurement
      const targetSeasonKey = season_key || inferSeasonKeyFromDate(date);
      await pgPool.query(
        `INSERT INTO visits (well_number, season_key, date, dtgwl_bmp, dtgwl_mbgl, remarks)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (well_number, season_key) DO UPDATE
         SET date = EXCLUDED.date,
             dtgwl_bmp = EXCLUDED.dtgwl_bmp,
             dtgwl_mbgl = EXCLUDED.dtgwl_mbgl,
             remarks = EXCLUDED.remarks;`,
        [
          formattedWellNum,
          targetSeasonKey,
          date || '',
          bmp !== undefined && bmp !== null && bmp !== '' ? parseFloat(bmp) : null,
          mbgl !== undefined && mbgl !== null && mbgl !== '' ? parseFloat(mbgl) : null,
          remarks || ''
        ]
      );
    }
    
    res.json({ success: true, well_number: formattedWellNum });
  } catch (err) {
    console.error("Error updating well measurement in PostgreSQL:", err);
    res.status(500).json({ error: err.message });
  }
});

// API: Bulk import groundwater level measurements from Field Book
app.post('/api/wells/bulk-import', async (req, res) => {
  const { records } = req.body;
  if (!Array.isArray(records) || records.length === 0) {
    return res.status(400).json({ error: "Invalid or empty records array" });
  }

  let successCount = 0;
  let errorCount = 0;
  const client = await pgPool.connect();
  const seenWells = new Set();

  try {
    await client.query('BEGIN');

    for (const rec of records) {
      const well_number = (rec.well_id || rec.well_number || rec.station_code || '').trim().toUpperCase();
      if (!well_number) {
        errorCount++;
        continue;
      }

      try {
        const date = rec.date || rec.visit_date || '';
        const bmp = (rec.dtgwl_bmp !== undefined && rec.dtgwl_bmp !== null && rec.dtgwl_bmp !== '' && !isNaN(parseFloat(rec.dtgwl_bmp))) ? parseFloat(rec.dtgwl_bmp) : null;
        const mbgl = (rec.dtgwl_mbgl !== undefined && rec.dtgwl_mbgl !== null && rec.dtgwl_mbgl !== '' && !isNaN(parseFloat(rec.dtgwl_mbgl)))
          ? parseFloat(rec.dtgwl_mbgl)
          : (bmp !== null && rec.parapet !== undefined ? bmp - parseFloat(rec.parapet) : null);
        const hasParapet = rec.parapet !== undefined && rec.parapet !== null && rec.parapet !== '' && !isNaN(parseFloat(rec.parapet));
        const parapet = hasParapet ? parseFloat(rec.parapet) : 0.0;
        const lat = rec.lat ? parseFloat(rec.lat) : null;
        const lon = rec.lon ? parseFloat(rec.lon) : null;
        const seasonKey = rec.season_key || inferSeasonKeyFromDate(date);
        const remarks = rec.remarks || 'Active';

        if (!seenWells.has(well_number)) {
          seenWells.add(well_number);
          const wellExists = await client.query(`SELECT well_number FROM wells WHERE well_number = $1`, [well_number]);
          if (wellExists.rows.length === 0) {
            await client.query(
              `INSERT INTO wells (well_number, district, block, location, well_type, lat, lon, lat_raw, lon_raw, parapet_height)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [
                well_number,
                rec.district || 'ALL',
                rec.block || 'ALL',
                rec.location || well_number,
                rec.well_type || 'DW',
                lat,
                lon,
                lat ? lat.toString() : '',
                lon ? lon.toString() : '',
                parapet
              ]
            );
          } else if (hasParapet) {
            // Update parapet_height for existing wells when provided in bulk upload/ingestion
            await client.query(
              `UPDATE wells SET parapet_height = $1 WHERE well_number = $2`,
              [parapet, well_number]
            );
          }
        }

        await client.query(
          `INSERT INTO visits (well_number, season_key, date, dtgwl_bmp, dtgwl_mbgl, remarks)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (well_number, season_key) DO UPDATE
           SET date = EXCLUDED.date,
               dtgwl_bmp = EXCLUDED.dtgwl_bmp,
               dtgwl_mbgl = EXCLUDED.dtgwl_mbgl,
               remarks = EXCLUDED.remarks;`,
          [well_number, seasonKey, date, bmp, mbgl, remarks]
        );
        successCount++;
      } catch (err) {
        console.error(`Error processing bulk record for ${well_number}:`, err);
        errorCount++;
      }
    }

    await client.query('COMMIT');
  } catch (txErr) {
    await client.query('ROLLBACK');
    console.error("Bulk import transaction error:", txErr);
    return res.status(500).json({ error: txErr.message });
  } finally {
    client.release();
  }

  res.json({ success: true, imported: successCount, failed: errorCount });
});


// Configure Multer for photo uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync(UPLOADS_DIR)) {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const wellNumber = req.body.well_number;
    if (!wellNumber) {
      return cb(new Error("Missing well_number for upload"));
    }
    cb(null, `${wellNumber}.jpg`);
  }
});

const upload = multer({ 
  storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// API: Upload site photo
app.post('/api/wells/upload-photo', upload.single('photo'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No photo uploaded" });
  }
  const wellNumber = req.body.well_number;
  res.json({ 
    success: true, 
    url: `/uploads/${wellNumber}.jpg?t=${Date.now()}`
  });
});

// API: Download current Excel sheet
app.get('/api/export', (req, res) => {
  if (fs.existsSync(EXCEL_FILE_PATH)) {
    res.download(EXCEL_FILE_PATH, 'CTC_WINTER_Field_Book_2026_Updated.xlsx');
  } else {
    res.status(404).json({ error: "Spreadsheet file not found" });
  }
});

// API: Download district-specific Excel sheet
app.get('/api/export/district', async (req, res) => {
  const { name } = req.query;
  if (!name) {
    return res.status(400).json({ error: "Missing district name parameter" });
  }
  
  try {
    const timestamp = Date.now();
    const tempFileName = `District_Report_${name}_${timestamp}.xlsx`;
    const tempFilePath = path.join(BACKUPS_DIR, tempFileName);
    
    const output = await runPythonHandler(['export_district', '--district', name, '--output', tempFilePath]);
    const result = JSON.parse(output);
    
    if (result.success && fs.existsSync(tempFilePath)) {
      res.download(tempFilePath, `${name}_District_Field_Book_2026.xlsx`, (err) => {
        try {
          if (fs.existsSync(tempFilePath)) {
            fs.unlinkSync(tempFilePath);
          }
        } catch (e) {
          console.error("Failed to delete temp export file:", e);
        }
      });
    } else {
      res.status(500).json({ error: result.error || "Failed to generate district report" });
    }
  } catch (err) {
    console.error("Error exporting district:", err);
    res.status(500).json({ error: err.message });
  }
});

// Proxy endpoint to query NWIC datastore API securely (bypasses CORS blocks)
const https = require('https');
app.all('/api/nwic/telemetry', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }

  const params = req.method === 'POST' ? req.body : req.query;
  const resource_id = params.resource_id || '7de68858-4e78-4a09-8a3a-c63c4a027eeb';
  const filters = params.filters ? (typeof params.filters === 'string' ? params.filters : JSON.stringify(params.filters)) : '{}';
  const limit = params.limit || 2500;
  const offset = params.offset || 0;
  const sort = params.sort || '_id desc';

  const queryParams = new URLSearchParams({
    resource_id: resource_id,
    filters: filters,
    limit: limit.toString(),
    offset: offset.toString(),
    sort: sort
  });

  const targetUrl = `https://nwdp.nwic.gov.in/api/3/action/datastore_search?${queryParams.toString()}`;

  https.get(targetUrl, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    }
  }, (nwRes) => {
    let body = '';
    nwRes.on('data', (chunk) => body += chunk);
    nwRes.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.status(nwRes.statusCode || 200).send(body);
    });
  }).on('error', (err) => {
    console.error("NWIC Proxy Error:", err);
    res.status(500).json({ error: "Failed to connect to NWIC server: " + err.message });
  });
});

// Proxy endpoint to query Google News RSS securely
app.get('/api/news', (req, res) => {
  const targetUrl = 'https://news.google.com/rss/search?q=groundwater+india+OR+groundwater+global&hl=en-IN&gl=IN&ceid=IN:en';
  https.get(targetUrl, (nwRes) => {
    let body = '';
    nwRes.on('data', (chunk) => body += chunk);
    nwRes.on('end', () => {
      res.setHeader('Content-Type', 'application/xml');
      res.status(nwRes.statusCode || 200).send(body);
    });
  }).on('error', (err) => {
    console.error("News Proxy Error:", err);
    res.status(500).json({ error: "Failed to connect to Google News: " + err.message });
  });
});

// Start the server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Groundwater server listening on 0.0.0.0:${PORT}`);
});
