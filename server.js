const express = require('express');
const { Pool } = require('pg');
const mqtt = require('mqtt');
const Pusher = require('pusher');
const cors = require('cors');
const dotenv = require('dotenv');
const authRoutes = require('./routes/auth');
const emailRoutes = require('./routes/emailRoutes');

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;

const allowedOrigins = [
  'http://localhost:3000',
  process.env.FRONTEND_URL,
].filter(Boolean);

// Middleware
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
}));
app.use(express.json());

// Setup Pusher
const pusher = new Pusher({
  appId: process.env.PUSHER_APP_ID,
  key: process.env.PUSHER_KEY,
  secret: process.env.PUSHER_SECRET,
  cluster: process.env.PUSHER_CLUSTER || 'ap1',
  useTLS: true,
});

// Setup koneksi PostgreSQL ke Neon
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Cache memory untuk data raw
let rawDataCache = [];

function parseAndValidate(rawData) {
  try {
    const sensor = JSON.parse(rawData.data);
    const radioObj = JSON.parse(rawData.radio);

    const timestampMs = Math.floor(radioObj.time * 1000);
    if (isNaN(timestampMs)) return null;
    const timestamp = new Date(timestampMs);

    if (
      typeof sensor.T !== 'number' ||
      typeof sensor.RH !== 'number' ||
      typeof sensor.GM !== 'number' ||
      typeof sensor.CO2 !== 'number' ||
      typeof sensor.Vol !== 'number' ||
      typeof sensor.Tm !== 'number'
    ) {
      return null;
    }

    return {
      temperature: sensor.T,
      humidity: sensor.RH,
      gm: sensor.GM,
      co2: sensor.CO2,
      vol: sensor.Vol,
      tm: sensor.Tm,
      timestamp,
    };
  } catch (e) {
    console.error('Parsing error:', e);
    return null;
  }
}

// Setup MQTT subscribe (hanya jalan di lokal)
if (process.env.VERCEL !== '1') {
  const mqttBrokerUrl = process.env.MQTT_BROKER_URL || 'tcp://mqtt.telkomiot.id:1883';
  const mqttOptions = {
    clientId: `compass-subscriber-${Math.random().toString(16).slice(2, 8)}`,
    username: process.env.MQTT_USERNAME,
    password: process.env.MQTT_PASSWORD,
  };
  const mqttTopic = process.env.MQTT_TOPIC;

  const mqttClient = mqtt.connect(mqttBrokerUrl, mqttOptions);

  mqttClient.on('connect', () => {
    console.log('Connected to MQTT broker');
    mqttClient.subscribe(mqttTopic, (err) => {
      if (err) console.error('Subscribe error:', err);
      else console.log(`Subscribed to topic: ${mqttTopic}`);
    });
  });

  mqttClient.on('message', async (topic, message) => {
    console.log(`MQTT message received on topic ${topic}: ${message.toString()}`);

    try {
      const rawPayload = JSON.parse(message.toString());

      rawDataCache.unshift(rawPayload);
      if (rawDataCache.length > 100) rawDataCache.pop();

      const filteredData = parseAndValidate(rawPayload);
      if (!filteredData) {
        console.warn('Invalid sensor data, skipped saving to DB');
        return;
      }

      await pool.query(
        `INSERT INTO sensor_data (temperature, humidity, gm, co2, vol, tm, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          filteredData.temperature,
          filteredData.humidity,
          filteredData.gm,
          filteredData.co2,
          filteredData.vol,
          filteredData.tm,
          filteredData.timestamp,
        ]
      );
      console.log('Filtered data saved:', filteredData);

      pusher.trigger('sensor-channel', 'new-data', filteredData);
    } catch (error) {
      console.error('❌ Error processing MQTT message:', error);
    }
  });
}

// -----------------------------------
// Endpoint HTTP untuk MQTT
// -----------------------------------

app.get('/raw', (req, res) => {
  res.json(rawDataCache);
});

app.get('/raw/filtered', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT temperature, humidity, gm, co2, vol, tm, timestamp
       FROM sensor_data ORDER BY timestamp DESC LIMIT 15`
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching filtered data:', error);
    res.status(500).send('Failed to fetch filtered data');
  }
});

app.post('/mqtt/raw', async (req, res) => {
  const rawData = req.body;
  console.log('Received raw data:', rawData);

  rawDataCache.unshift(rawData);
  if (rawDataCache.length > 100) rawDataCache.pop();

  const filteredData = parseAndValidate(rawData);
  if (!filteredData) {
    console.warn('Invalid sensor data, skipped saving to DB');
    return res.status(400).send('Invalid sensor data');
  }

  try {
    await pool.query(
      `INSERT INTO sensor_data (temperature, humidity, gm, co2, vol, tm, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        filteredData.temperature,
        filteredData.humidity,
        filteredData.gm,
        filteredData.co2,
        filteredData.vol,
        filteredData.tm,
        filteredData.timestamp,
      ]
    );
    console.log('Filtered data saved:', filteredData);

    pusher.trigger('sensor-channel', 'new-data', filteredData);
    res.status(200).send('Raw data cached and filtered data saved');
  } catch (error) {
    console.error('❌ Failed to save HTTP filtered data:', error);
    res.status(500).send('Failed to save filtered data');
  }
});

// -----------------------------------
// Routes & Root
// -----------------------------------

app.use('/api/auth', authRoutes);
app.use('/api/email', emailRoutes);

app.get('/', (req, res) => {
  res.send('Server berjalan dengan baik');
});

// Jalankan listen hanya di lokal
if (process.env.VERCEL !== '1') {
  app.listen(port, () => {
    console.log(`Server berjalan di http://localhost:${port}`);
  });
}

// Wajib untuk Vercel
module.exports = app;