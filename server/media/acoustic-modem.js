// Chandra (Yang) — FRAY-TAPE Bell-202 FSK Acoustic Modem (1200/2200 Hz, 300 baud, CRC-16 CCITT)
// 100% bit-for-bit wire-compatible with FRAYMUS OS (Yin) `engines/media/wasmAudioDsp.js`.
// Enables true zero-network, air-gapped audio exchange of signed proof receipts, Walkie-Talkie invites,
// and compact NOMAD survival recipes over speaker-to-mic, tape loop, or physical RF walkie-talkie.

function crc16Ccitt(buf) {
  let crc = 0xffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xffff) : ((crc << 1) & 0xffff);
    }
  }
  return crc;
}

function goertzelPower(samples, offset, count, targetFreq, sampleRate) {
  const omega = (2 * Math.PI * targetFreq) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let q0 = 0, q1 = 0, q2 = 0;
  for (let i = 0; i < count; i += 1) {
    q0 = coeff * q1 - q2 + samples[offset + i];
    q2 = q1;
    q1 = q0;
  }
  return q1 * q1 + q2 * q2 - q1 * q2 * coeff;
}

export function encodePcmToWav(pcmBuf, { sampleRate = 48_000, channels = 1 } = {}) {
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = pcmBuf.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuf]);
}

/**
 * Modulate payload bytes (<= 1024 bytes) into a 48kHz mono s16le Bell-202 FSK WAV/PCM audio burst.
 * Wire frame: [0x55, 0x55, 0x7E, lenHi, lenLo, ...payload, crcHi, crcLo]
 */
export function encodeAcousticBurst(payloadBufOrStr, { sampleRate = 48_000, baud = 300, amplitude = 0.55 } = {}) {
  const payload = Buffer.isBuffer(payloadBufOrStr)
    ? payloadBufOrStr
    : Buffer.from(String(payloadBufOrStr || ''), 'utf8');
  if (payload.length === 0 || payload.length > 1024) {
    throw new Error('Acoustic burst payload must be between 1 and 1024 bytes.');
  }
  const lenHeader = Buffer.from([(payload.length >> 8) & 0xff, payload.length & 0xff]);
  const body = Buffer.concat([lenHeader, payload]);
  const crc = crc16Ccitt(body);
  const frame = Buffer.concat([
    Buffer.from([0x55, 0x55, 0x7e]),
    body,
    Buffer.from([(crc >> 8) & 0xff, crc & 0xff]),
  ]);

  const samplesPerBit = Math.round(sampleRate / baud);
  const totalBits = frame.length * 8;
  const pcm = Buffer.alloc(totalBits * samplesPerBit * 2);
  let phase = 0;
  let outIdx = 0;
  for (let bi = 0; bi < frame.length; bi += 1) {
    const byte = frame[bi];
    for (let bit = 7; bit >= 0; bit -= 1) {
      const freq = ((byte >> bit) & 1) === 1 ? 1200 : 2200;
      const step = (2 * Math.PI * freq) / sampleRate;
      for (let s = 0; s < samplesPerBit; s += 1) {
        const val = Math.round(Math.sin(phase) * amplitude * 32767);
        pcm.writeInt16LE(Math.max(-32768, Math.min(32767, val)), outIdx);
        outIdx += 2;
        phase += step;
        if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
      }
    }
  }
  return {
    ok: true,
    pcm,
    wav: encodePcmToWav(pcm, { sampleRate, channels: 1 }),
    payload_bytes: payload.length,
    duration_sec: Number(((totalBits * samplesPerBit) / sampleRate).toFixed(3)),
    crc16_hex: crc.toString(16).padStart(4, '0'),
    baud,
    sample_rate: sampleRate,
  };
}

/**
 * Demodulate a 48kHz mono s16le Bell-202 FSK PCM or WAV buffer (from FRAYMUS OS or Chandra) back into verified bytes.
 */
export function decodeAcousticBurst(pcmOrWavBuf, { sampleRate = 48_000, baud = 300 } = {}) {
  let pcm = Buffer.isBuffer(pcmOrWavBuf) ? pcmOrWavBuf : Buffer.from(pcmOrWavBuf);
  if (pcm.length > 44 && pcm.subarray(0, 4).toString('ascii') === 'RIFF') {
    pcm = pcm.subarray(44);
  }
  const samplesPerBit = Math.round(sampleRate / baud);
  const sampleCount = Math.floor(pcm.length / 2);
  const samples = new Float64Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) samples[i] = pcm.readInt16LE(i * 2) / 32768;

  const totalBits = Math.floor(sampleCount / samplesPerBit);
  const bits = new Uint8Array(totalBits);
  for (let b = 0; b < totalBits; b += 1) {
    const off = b * samplesPerBit;
    const p1 = goertzelPower(samples, off, samplesPerBit, 1200, sampleRate);
    const p0 = goertzelPower(samples, off, samplesPerBit, 2200, sampleRate);
    bits[b] = p1 >= p0 ? 1 : 0;
  }

  const byteCount = Math.floor(bits.length / 8);
  const bytes = Buffer.alloc(byteCount);
  for (let i = 0; i < byteCount; i += 1) {
    let v = 0;
    for (let k = 0; k < 8; k += 1) v = (v << 1) | bits[i * 8 + k];
    bytes[i] = v;
  }

  const syncIdx = bytes.indexOf(Buffer.from([0x55, 0x55, 0x7e]));
  if (syncIdx < 0 || syncIdx + 7 > bytes.length) {
    return { ok: false, error: 'Bell-202 sync preamble (0x55 0x55 0x7E) not found.' };
  }
  const len = (bytes[syncIdx + 3] << 8) | bytes[syncIdx + 4];
  if (len === 0 || syncIdx + 5 + len + 2 > bytes.length) {
    return { ok: false, error: `Invalid acoustic packet length (${len}).` };
  }
  const body = bytes.subarray(syncIdx + 3, syncIdx + 5 + len);
  const payload = bytes.subarray(syncIdx + 5, syncIdx + 5 + len);
  const storedCrc = (bytes[syncIdx + 5 + len] << 8) | bytes[syncIdx + 5 + len + 1];
  const calcCrc = crc16Ccitt(body);
  if (storedCrc !== calcCrc) {
    return { ok: false, error: `CRC-16 mismatch (expected ${calcCrc.toString(16)}, got ${storedCrc.toString(16)}).` };
  }
  return {
    ok: true,
    payload,
    text: payload.toString('utf8'),
    bytes: payload.length,
    crc16_hex: calcCrc.toString(16).padStart(4, '0'),
  };
}
