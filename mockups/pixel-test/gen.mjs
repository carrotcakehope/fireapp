// Gemini(Nano Banana) 이미지 생성 시험 스크립트
// 키는 파일에 적지 않고 환경변수 GEMINI_API_KEY에서만 읽는다.
// 사용: node gen.mjs <출력파일.png> <프롬프트파일.txt> [모델] [비율]
import { readFile, writeFile } from 'node:fs/promises';

const [out, promptFile, model = 'gemini-3.1-flash-image', aspect = '16:9'] = process.argv.slice(2);
const key = process.env.GEMINI_API_KEY;
if (!key) { console.error('GEMINI_API_KEY 환경변수가 없습니다'); process.exit(1); }
const prompt = await readFile(promptFile, 'utf8');

const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
  body: JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: aspect } },
  }),
});
const data = await res.json();
if (!res.ok) { console.error('오류', res.status, JSON.stringify(data.error ?? data).slice(0, 800)); process.exit(2); }
const parts = data.candidates?.[0]?.content?.parts ?? [];
const img = parts.find(p => p.inlineData);
if (!img) { console.error('이미지 없음:', JSON.stringify(data).slice(0, 800)); process.exit(3); }
await writeFile(out, Buffer.from(img.inlineData.data, 'base64'));
console.log('저장:', out, '| 사용량:', JSON.stringify(data.usageMetadata ?? {}));
