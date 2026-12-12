export function makeBaseline(samples) {
  if (samples.length < 10) throw new Error('基线样本不足');
  const angles = Array.from({ length: 6 }, (_, channel) => {
    const values = samples.map(sample => sample.angles[channel]).sort((first, second) => first - second);
    return (values[Math.floor((values.length - 1) / 2)] + values[Math.ceil((values.length - 1) / 2)]) / 2;
  });
  const noise = angles.map((baseline, channel) => Math.max(...samples.map(sample => Math.abs(sample.angles[channel] - baseline))));
  return { angles, noise };
}

export function capturePose(samples) {
  if (samples.length !== 10 || new Set(samples.map(sample => sample.sequence)).size !== 10)
    throw new Error('需要 10 个不同序号的新样本');
  for (const sample of samples) {
    if (!Array.isArray(sample.angles) || sample.angles.length !== 6 || sample.angles.some(value => !Number.isInteger(value) || value < 0 || value > 1000) ||
        !Array.isArray(sample.faultBytes) || sample.faultBytes.length !== 6 || sample.faultBytes.some(value => value !== 0))
      throw new Error('角度或故障反馈无效');
  }
  const baseline = makeBaseline(samples);
  if (Math.max(...baseline.noise) > 5) throw new Error('姿态不稳定：最大偏差超过 5，请停止调整后重新采集');
  return { angles: baseline.angles.map(Math.round), noise: baseline.noise };
}

export function summarize(samples, baseline, threshold) {
  const limits = baseline.noise.map(noise => Math.max(threshold, Math.ceil(noise * 3 + 2)));
  const peaks = Array(6).fill(0);
  const runs = Array(6).fill(0);
  const longest = Array(6).fill(0);
  for (const sample of samples) {
    for (let channel = 0; channel < 6; channel++) {
      const change = Math.abs(sample.angles[channel] - baseline.angles[channel]);
      peaks[channel] = Math.max(peaks[channel], change);
      runs[channel] = change >= limits[channel] ? runs[channel] + 1 : 0;
      longest[channel] = Math.max(longest[channel], runs[channel]);
    }
  }
  const candidates = longest.flatMap((length, channel) => length >= 3 ? [channel] : []);
  const label = samples.length < 3 ? '样本不足' : candidates.length === 0 ? '未检测到持续变化' : candidates.length === 1 ? `CH${candidates[0]} · 待人工确认` : `多通道变化 · ${candidates.map(channel => `CH${channel}`).join(' / ')}`;
  return { peaks, limits, candidates, label };
}

export function csvCell(value) {
  let text = String(value ?? '');
  if (typeof value !== 'number' && (/^\s*[=+@-]/.test(text) || /^[\t\r\n]/.test(text))) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}