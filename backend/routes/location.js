const express = require('express');
const axios = require('axios');
const router = express.Router();

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';
const NOMINATIM_HEADERS = {
  'User-Agent': 'SwamyBakery/1.0 (https://swamybakery.in; swamybakery3@gmail.com)',
  'Accept-Language': 'en-IN,en;q=0.9',
};

function parseNominatimAddress(data) {
  const a = data?.address || {};
  const house = a.house_number || a.building || '';
  const street = a.road || a.pedestrian || a.residential || a.footway || '';
  const area = a.suburb || a.neighbourhood || a.village || a.town || a.city_district || a.county || '';
  const city = a.city || a.town || a.state_district || a.county || a.village || '';
  const state = a.state || '';
  const pincode = String(a.postcode || '').replace(/\D/g, '').slice(0, 6);
  const landmark = a.amenity || a.shop || a.tourism || '';
  return {
    house,
    street,
    area,
    city,
    state,
    pincode,
    landmark,
    displayName: data?.display_name || [house, street, area, city, state, pincode].filter(Boolean).join(', '),
    lat: data?.lat ? Number(data.lat) : null,
    lng: data?.lon ? Number(data.lon) : null,
  };
}

// ── GET /api/location/reverse?lat=...&lng=... ─────────────────
router.get('/reverse', async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ success: false, message: 'Valid latitude and longitude are required' });
  }

  try {
    const r = await axios.get(`${NOMINATIM_BASE}/reverse`, {
      params: { lat, lon: lng, format: 'jsonv2', addressdetails: 1, zoom: 18 },
      headers: NOMINATIM_HEADERS,
      timeout: 8000,
    });
    if (!r.data || r.data.error) {
      return res.status(404).json({ success: false, message: 'Could not determine address for this location' });
    }
    const parsed = parseNominatimAddress(r.data);
    res.json({ success: true, address: parsed });
  } catch (err) {
    console.error('Reverse geocode error:', err.message);
    res.status(502).json({ success: false, message: 'Location lookup service temporarily unavailable. Please enter address manually.' });
  }
});

// ── GET /api/location/search?q=... ────────────────────────────
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 3 || q.length > 160) {
    return res.status(400).json({ success: false, message: 'Search query must be between 3 and 160 characters' });
  }

  try {
    const r = await axios.get(`${NOMINATIM_BASE}/search`, {
      params: { q, format: 'jsonv2', addressdetails: 1, countrycodes: 'in', limit: 5 },
      headers: NOMINATIM_HEADERS,
      timeout: 8000,
    });
    const results = (Array.isArray(r.data) ? r.data : []).map(parseNominatimAddress);
    res.json({ success: true, results });
  } catch (err) {
    console.error('Location search error:', err.message);
    res.status(502).json({ success: false, message: 'Map search temporarily unavailable. Please enter address manually.' });
  }
});

module.exports = router;
