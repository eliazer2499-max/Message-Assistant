// 1.1.45 scripted brain for image/video tests.
let n = 0;
export default async function mock({ items, tools, noTools }) {
  const last = items[items.length - 1];
  if (last.role === 'tool') return { text: `Here it is — made for you. (${last.name}: ${JSON.stringify(last.result).slice(0, 200)}) Want any change?`, calls: [] };
  const t = String(last.text || '');
  const id = 'call-' + (++n);
  const has = (name) => (tools || []).some(x => x.name === name);
  if (/refuse-video/i.test(t)) return { text: "I can't make videos — video generation is not something I can do. Try a video app instead.", calls: [] };
  if (!noTools && has('video_make') && /create me the video|make a video/i.test(t))
    return { text: '', calls: [{ id, name: 'video_make', args: { title: 'Sunrise Story', seconds: 9, aspect: '9:16',
      scenes: 'Welcome | golden sunrise over hills, cinematic | Welcome to our story.\nThe market | colorful spice market, warm light | Every morning begins here.\nGood night | calm evening sky over a village | And the day ends in peace.' } }] };
  if (!noTools && has('image_generate') && /draw|picture/i.test(t))
    return { text: '', calls: [{ id, name: 'image_generate', args: { prompt: 'A red apple on a white table, bright daylight, photograph', aspect: '1:1', name: 'apple' } }] };
  return { text: 'echo: ' + t, calls: [] };
}
