// Daylight + real-weather atmosphere: sun/sky follow the hour, and rain,
// snow, fog, wind, clouds and lightning play over the home. Particles are
// capped Points clouds, only animated while their effect is on.
import * as THREE from 'three';
import { daylightAt, weatherMood } from '../weather.js';

const REDUCED = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function points(count, { color, size, opacity, additive = false }) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  const mat = new THREE.PointsMaterial({
    color, size, transparent: true, opacity, depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending, sizeAttenuation: true,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  pts.visible = false;
  return pts;
}

function glowSprite(color, scale) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(255,240,200,0.55)');
  g.addColorStop(1, 'rgba(255,240,200,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex, color, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending,
  }));
  sprite.scale.setScalar(scale);
  sprite.visible = false;
  return sprite;
}

export function createAtmosphere(scene, { center, span, moon, hemi, baseBg }) {
  const group = new THREE.Group();
  scene.add(group);
  const W = span * 1.5; const H = 9;
  const seed = (pts, yMax = H) => {
    const pos = pts.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += 1) {
      pos.setXYZ(i, center.x + (Math.random() - 0.5) * W, Math.random() * yMax, center.z + (Math.random() - 0.5) * W);
    }
    pos.needsUpdate = true;
  };
  const rain = points(REDUCED ? 500 : 2600, { color: 0x9fc4e8, size: 0.055, opacity: 0.75 });
  const snow = points(REDUCED ? 300 : 1400, { color: 0xffffff, size: 0.09, opacity: 0.95 });
  const wind = points(REDUCED ? 120 : 500, { color: 0xd8e6f2, size: 0.045, opacity: 0.5, additive: true });
  const stars = points(700, { color: 0xcdd8ff, size: 0.05, opacity: 0.9, additive: true });
  seed(rain); seed(snow); seed(wind, 4);
  { // stars on a dome
    const pos = stars.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += 1) {
      const a = Math.random() * Math.PI * 2; const e = Math.random() * 1.1 + 0.15; const r = span * 2.6;
      pos.setXYZ(i, center.x + Math.cos(a) * Math.cos(e) * r, Math.sin(e) * r * 0.55, center.z + Math.sin(a) * Math.cos(e) * r);
    }
    pos.needsUpdate = true;
  }
  const sunGlow = glowSprite(0xffe9b8, span * 0.85);
  const clouds = [];
  for (let i = 0; i < 7; i += 1) {
    const c = glowSprite(0x8a97a8, span * (0.55 + Math.random() * 0.5));
    c.material.blending = THREE.NormalBlending;
    c.position.set(center.x + (Math.random() - 0.5) * W, H + 1.5 + Math.random() * 2, center.z + (Math.random() - 0.5) * W);
    clouds.push(c); group.add(c);
  }
  const flash = new THREE.PointLight(0xcfe0ff, 0, span * 4, 1.2);
  flash.position.set(center.x, H + 4, center.z);
  group.add(rain, snow, wind, stars, sunGlow, flash);

  let state = { daylight: false, weather: null, hour: null };
  let nextBolt = 0; let boltUntil = 0;

  function apply(now = Date.now()) {
    const { daylight, weather } = state;
    if (!daylight && !weather) {
      scene.background.set(baseBg);
      scene.fog = null;
      hemi.color.set(0x8ea6ff); hemi.groundColor.set(0x0b0e17); hemi.intensity = 0.42;
      moon.color.set(0xa9c0ff); moon.intensity = 0.6;
      for (const p of [rain, snow, wind, stars, sunGlow, ...clouds]) p.visible = false;
      flash.intensity = 0;
      return false;
    }
    const d = new Date(now);
    const hour = state.hour ?? (d.getHours() + d.getMinutes() / 60);
    const day = daylightAt(hour);
    const kind = weather?.kind || 'clear';
    const mood = weatherMood(kind);
    const dim = weather ? mood.dim : 1;
    scene.background.set(day.sky).multiplyScalar(weather ? 0.55 + dim * 0.45 : 1);
    scene.fog = mood.fog && weather ? new THREE.FogExp2(scene.background.getHex(), mood.fog) : null;
    hemi.color.set(day.hemi); hemi.intensity = day.hemiI * dim;
    moon.color.set(day.sun); moon.intensity = day.sunI * dim;
    const az = THREE.MathUtils.degToRad(day.az); const el = THREE.MathUtils.degToRad(Math.max(6, day.el));
    moon.position.set(
      center.x + Math.sin(az) * Math.cos(el) * span * 1.4,
      Math.sin(el) * span * 1.4 + 2,
      center.z + Math.cos(az) * Math.cos(el) * span * 1.4,
    );
    moon.target.position.set(center.x, 0, center.z);
    stars.visible = !day.isDay && (!weather || ['clear', 'partly'].includes(kind));
    sunGlow.visible = day.isDay && (!weather || ['clear', 'partly'].includes(kind));
    if (sunGlow.visible) {
      sunGlow.position.copy(moon.position).multiplyScalar(1.15);
      sunGlow.material.opacity = kind === 'clear' ? 0.85 : 0.45;
    }
    const cloudy = weather && ['partly', 'cloudy', 'rain', 'drizzle', 'storm', 'snow', 'fog'].includes(kind);
    for (const c of clouds) {
      c.visible = Boolean(cloudy);
      c.material.opacity = kind === 'storm' ? 0.5 : kind === 'cloudy' ? 0.42 : 0.28;
      c.material.color.set(day.isDay ? (kind === 'storm' ? 0x3d4656 : 0x9aa7b8) : 0x232c3e);
    }
    rain.visible = weather && ['rain', 'drizzle', 'storm'].includes(kind);
    rain.material.opacity = kind === 'drizzle' ? 0.45 : 0.8;
    snow.visible = weather && kind === 'snow';
    wind.visible = weather && (weather.wind || 0) >= 18;
    return true;
  }

  function update(dt, now) {
    if (!state.daylight && !state.weather) return false;
    const kind = state.weather?.kind;
    const fall = (pts, speed, drift) => {
      const pos = pts.geometry.attributes.position;
      for (let i = 0; i < pos.count; i += 1) {
        let y = pos.getY(i) - speed * dt * (0.7 + ((i * 37) % 10) / 16);
        if (y < 0) y = H;
        pos.setY(i, y);
        if (drift) pos.setX(i, pos.getX(i) + drift * dt);
      }
      pos.needsUpdate = true;
    };
    if (rain.visible) fall(rain, kind === 'storm' ? 11 : kind === 'drizzle' ? 4.5 : 8, (state.weather.wind || 0) * 0.02);
    if (snow.visible) fall(snow, 0.9, Math.sin(now / 900) * 0.35);
    if (wind.visible) {
      const pos = wind.geometry.attributes.position;
      const speed = 2 + (state.weather.wind || 0) * 0.14;
      for (let i = 0; i < pos.count; i += 1) {
        let x = pos.getX(i) + speed * dt * (0.6 + ((i * 53) % 10) / 12);
        if (x > center.x + W / 2) x = center.x - W / 2;
        pos.setX(i, x);
        pos.setY(i, Math.max(0.15, pos.getY(i) + Math.sin(now / 300 + i) * dt * 0.5));
      }
      pos.needsUpdate = true;
    }
    for (const c of clouds) if (c.visible) {
      c.position.x += dt * (0.12 + (state.weather?.wind || 0) * 0.008);
      if (c.position.x > center.x + W / 2) c.position.x = center.x - W / 2;
    }
    if (kind === 'storm' && !REDUCED) {
      if (now > nextBolt) { boltUntil = now + 90 + Math.random() * 140; nextBolt = now + 2600 + Math.random() * 6500; }
      flash.intensity = now < boltUntil ? 260 + Math.random() * 220 : 0;
    } else flash.intensity = 0;
    if (stars.visible) stars.material.opacity = 0.65 + 0.3 * Math.sin(now / 700);
    return rain.visible || snow.visible || wind.visible || kind === 'storm' || clouds.some((c) => c.visible) || stars.visible;
  }

  return {
    set(next) { state = { ...state, ...next }; return apply(); },
    apply, update,
    get active() { return state.daylight || Boolean(state.weather); },
  };
}
