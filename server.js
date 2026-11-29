const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();

app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname));

// Carpeta persistente para guardar los videos de auditoría QR
const VIDEOS_DIR = path.join(__dirname, 'videos');
if (!fs.existsSync(VIDEOS_DIR)) {
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
}
app.use('/videos', express.static(VIDEOS_DIR));

const DB_FILE = path.join(__dirname, 'tcp_cloud_db.json');

let cloudDB = {
  telemetria: { combustible: 85, bateria: 12.6, uteOk: true, generadorOk: false, amperaje: 0, updatedAt: null },
  telemetriaPorPlaca: {},
  comandosPendientes: {},
  appState: null
};

if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    cloudDB = Object.assign(cloudDB, loaded);
  } catch (err) {
    console.error('Error leyendo DB inicial:', err);
  }
}

function saveCloudDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(cloudDB, null, 2), 'utf8');
  } catch (err) {
    console.error('Error guardando DB:', err);
  }
}

// Endpoint de lectura rápida para placa / respaldo local
app.get('/api/estado', (req, res) => {
  const deviceId = req.query.deviceId;
  if (deviceId && cloudDB.telemetriaPorPlaca && cloudDB.telemetriaPorPlaca[deviceId]) {
    return res.json(cloudDB.telemetriaPorPlaca[deviceId]);
  }
  res.json(cloudDB.telemetria);
});

// Recepción de telemetría HTTP desde placa ESP8266/ESP32 (enrutada por deviceId)
app.post('/api/telemetria', (req, res) => {
  const payload = req.body || {};
  const deviceId = (payload.deviceId || payload.id || 'TCP-01').toString().trim().toUpperCase();
  const record = {
    ...payload,
    deviceId,
    updatedAt: new Date().toISOString()
  };

  cloudDB.telemetria = { ...cloudDB.telemetria, ...record };
  if (!cloudDB.telemetriaPorPlaca) cloudDB.telemetriaPorPlaca = {};
  cloudDB.telemetriaPorPlaca[deviceId] = {
    ...(cloudDB.telemetriaPorPlaca[deviceId] || {}),
    ...record
  };

  // Si existe appState sincronizado, actualizar también la telemetría del edificio vinculado a ese deviceId
  if (cloudDB.appState && Array.isArray(cloudDB.appState.buildings)) {
    const b = cloudDB.appState.buildings.find(
      item => (item.deviceId || '').toUpperCase() === deviceId
    );
    if (b) {
      if (!cloudDB.appState.telemetryByBuilding) cloudDB.appState.telemetryByBuilding = {};
      const prev = cloudDB.appState.telemetryByBuilding[b.id] || {
        fuel: 85, batt: 12.8, uteOk: true, generadorOk: false, amps: 0
      };
      cloudDB.appState.telemetryByBuilding[b.id] = {
        fuel: typeof payload.gasoil === 'number' ? payload.gasoil : (typeof payload.combustible === 'number' ? payload.combustible : prev.fuel),
        batt: typeof payload.bateria === 'number' ? payload.bateria : prev.batt,
        uteOk: typeof payload.red_ute === 'boolean' ? payload.red_ute : (typeof payload.uteOk === 'boolean' ? payload.uteOk : prev.uteOk),
        generadorOk: typeof payload.generador_ok === 'boolean' ? payload.generador_ok : (typeof payload.generadorOk === 'boolean' ? payload.generadorOk : prev.generadorOk),
        amps: typeof payload.amperaje === 'number' ? payload.amperaje : prev.amps,
        updatedAt: record.updatedAt
      };
    }
  }

  saveCloudDB();
  res.json({ ok: true, deviceId, updatedAt: record.updatedAt });
});

// Control Bidireccional HTTP (Web -> Placa)
app.post('/api/comando', (req, res) => {
  const { deviceId, action, value } = req.body || {};
  const id = (deviceId || 'TCP-01').toString().trim().toUpperCase();
  if (!action) return res.status(400).json({ ok: false, error: 'Falta action' });

  if (!cloudDB.comandosPendientes) cloudDB.comandosPendientes = {};
  cloudDB.comandosPendientes[id] = {
    action,
    value: value !== undefined ? value : true,
    createdAt: new Date().toISOString()
  };
  saveCloudDB();
  res.json({ ok: true, deviceId: id, command: cloudDB.comandosPendientes[id] });
});

// La placa puede consultar periódicamente si tiene una orden pendiente (arranque prueba / reset alarma)
app.get('/api/comando/:deviceId', (req, res) => {
  const id = (req.params.deviceId || 'TCP-01').toString().trim().toUpperCase();
  const cmd = cloudDB.comandosPendientes ? cloudDB.comandosPendientes[id] : null;
  if (cmd) {
    delete cloudDB.comandosPendientes[id];
    saveCloudDB();
    return res.json({ hasCommand: true, ...cmd });
  }
  res.json({ hasCommand: false });
});

// Subida y respaldo real de video de auditoría QR en Railway
app.post('/api/upload-video', (req, res) => {
  try {
    const { fileName, videoBase64 } = req.body || {};
    if (!fileName || !videoBase64) {
      return res.status(400).json({ ok: false, error: 'Faltan datos de video' });
    }
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const base64Data = videoBase64.replace(/^data:video\/\w+;base64,/, '');
    const filePath = path.join(VIDEOS_DIR, safeName);
    fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));
    return res.json({
      ok: true,
      fileName: safeName,
      url: `/videos/${safeName}`
    });
  } catch (err) {
    console.error('Error guardando video:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Sincronización completa del estado de la app web
app.get('/api/state', (req, res) => {
  res.json({
    ok: true,
    telemetria: cloudDB.telemetria,
    telemetriaPorPlaca: cloudDB.telemetriaPorPlaca || {},
    appState: cloudDB.appState
  });
});

app.post('/api/state', (req, res) => {
  if (req.body && req.body.appState) {
    cloudDB.appState = req.body.appState;
    saveCloudDB();
    return res.json({ ok: true, savedAt: new Date().toISOString() });
  }
  res.status(400).json({ ok: false, error: 'Datos inválidos' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Total Control Punta Cloud v7.0 activo en puerto ${PORT}`);
});
