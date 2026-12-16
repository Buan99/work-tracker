import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { analyze } from '../plugins/slicer/static/analysis.js';
import { buildSlicePlan, readNumber } from '../plugins/slicer/static/planner.js';
import { decodePngForSlicing } from '../plugins/slicer/static/png-stream.js';

const config = { cropMode: 'auto-per-slice', targetHeight: 300, overlap: 60, headerHeight: 0, smartSeam: true };

function source(width, height, points) {
  return { width, height, getBandImageData(x0, y0, w, h) {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    for (const [x, y, value = 0] of points) {
      if (x < x0 || x >= x0 + w || y < y0 || y >= y0 + h) continue;
      const i = ((y - y0) * w + x - x0) * 4;
      data.fill(value, i, i + 3);
    }
    return { data, width: w, height: h };
  } };
}

test('自动裁剪保留宽图最后一行孤立字符和单像素长行末端', () => {
  const points = [[350, 30], [1999, 171], [38, 2140]];
  const rows = analyze(source(2100, 2200, points));
  for (const cropMode of ['auto', 'auto-per-slice']) {
    const { plan, effectiveHeight } = buildSlicePlan(rows, { ...config, cropMode });
    assert.equal(effectiveHeight, 2165);
    for (const [x, y] of points) {
      assert.ok(plan.some(s => y >= s.y0 && y < s.y1 && x >= s.cropLeft && x < s.cropRight));
    }
  }
});

test('零重叠时智能寻缝也不留缺口，窄图手动裁剪坐标合法', () => {
  assert.equal(readNumber('0', 60, 0, 200), 0);
  assert.equal(readNumber('', 60, 0, 200), 60);
  const rows = analyze(source(40, 2400, [[20, 2399]]));
  const { plan } = buildSlicePlan(rows, { ...config, overlap: 0, cropMode: 'manual', manualLeft: 38, manualRight: 38 });
  assert.ok(plan.length > 1);
  assert.equal(plan[0].y0, 0);
  for (const [i, slice] of plan.entries()) {
    assert.equal(slice.cropLeft, 0);
    assert.equal(slice.cropWidth, 40);
    if (i > 0) assert.equal(slice.y0, plan[i - 1].y1);
  }
  assert.equal(plan.at(-1).y1, 2400);
});

test('超过切片上限时报错而不是返回截断结果', () => {
  const rows = { width: 200, height: 160000 };
  assert.throws(() => buildSlicePlan(rows, { ...config, cropMode: 'none', smartSeam: false }), /超过 500 张/);
});

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length);
  header.write(type, 4);
  return Buffer.concat([header, data, Buffer.alloc(4)]);
}

function samplePng(data) {
  const ihdr = Buffer.from([0,0,0,2, 0,0,0,2, 8,2,0,0,0]);
  const compressed = deflateSync(data);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr),
    chunk('IDAT', compressed.subarray(0, 5)), chunk('IDAT', compressed.subarray(5)), chunk('IEND', Buffer.alloc(0))]);
}

test('PNG 解压逐行反滤波，支持分段 IDAT 并拒绝不完整像素', async () => {
  globalThis.ImageData = class { constructor(data) { this.data = data; } };
  try {
    const data = Buffer.from([1,10,20,30,1,2,3, 2,2,3,4,5,6,7]);
    const png = await decodePngForSlicing(samplePng(data));
    assert.deepEqual([...png.getBandRGBA(0, 2).data], [10,20,30,255,11,22,33,255,12,23,34,255,16,28,40,255]);
    await assert.rejects(decodePngForSlicing(samplePng(data.subarray(0, -1))), /像素流长度异常/);
  } finally { delete globalThis.ImageData; }
});
