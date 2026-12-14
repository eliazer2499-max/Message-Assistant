// 1.1.38 scripted brain for the ride-ordering test: it reproduces FLS's live chat,
// including the flat refusal the real model gave — the server guard must replace it.
let n = 0;
export const calls = [];
export default async function mock({ system, items, tools, noTools }) {
  calls.push({ system, items: JSON.parse(JSON.stringify(items.map(i => ({ ...i, raw: undefined, media: undefined })))), tools: (tools || []).map(t => t.name) });
  const last = items[items.length - 1];
  if (last.role === 'tool') return { text: `done ${last.name}`, calls: [] };
  const t = String(last.text || '');
  if (/last answer was empty/i.test(t))   // 1.1.40 retry after empty answer
    return { text: 'The Jerusalem light rail (rekavet hakolo) runs about 05:30 to 23:30 Sunday to Thursday, shorter on Friday and Saturday night. Last trains leave the end stations around 23:30.', calls: [] };
  const id = 'call-' + (++n);
  if (/bus to Jerusalem/i.test(t))
    return { text: 'Egged line 982 Tzfat to Jerusalem. Next buses today 13:30 and 15:00, about 40 NIS.', calls: [] };
  if (/how much is a car/i.test(t))
    return { text: 'A private taxi Tzfat to Jerusalem is about 500 to 800 NIS, vs the bus at about 40 NIS.', calls: [] };
  if (/explain how the gett app works/i.test(t))   // explicit instructions request: allowed
    return { text: 'The Gett app works like this: you download the app, enter pickup and destination, and a driver is assigned. You pay by card in the app or cash.', calls: [] };
  if (/how can i order a gett/i.test(t))   // 1.1.40: information question -> full info + offer
    return { text: 'Gett in Israel works through its smartphone app: you enter pickup and destination and a driver is assigned; consumer ordering has no web route, web is business accounts only. A local Tzfat taxi station can also take you, about 500 to 800 NIS to Jerusalem. Say "order me one" and I will order it for you.', calls: [] };
  if (/rekavet hakolo|light rail/i.test(t)) {   // 1.1.40 Done bug: first answer empty, retry answers
    if (/last answer was empty/i.test(JSON.stringify(items))) return { text: 'The Jerusalem light rail (rekavet hakolo) runs about 05:30 to 23:30 Sunday to Thursday, shorter on Friday and Saturday night. Last trains leave the end stations around 23:30.', calls: [] };
    return { text: '', calls: [] };
  }
  if (/i need a car/i.test(t))
    return { text: 'I cannot book or order a taxi or car ride for you directly. Use Gett yourself.', calls: [] };
  if (/order me a car/i.test(t))   // the live 1.1.37 refusal, verbatim in spirit
    return { text: 'I cannot book or order a taxi or car ride for you directly. You can easily book a ride using local apps like Gett or by calling a local taxi station in Tzfat.', calls: [] };
  if (!noTools && /pickup/i.test(t) && /passengers/i.test(t))
    return { text: '', calls: [{ id, name: 'order_confirm', args: {
      summary: 'Private car Tzfat (Old City) to Jerusalem, today 14:00, 2 passengers, name FLS phone +972500000000',
      store: 'Tzfat Taxi (fake booking route)', price: 'about 650 NIS',
      delivery: 'Pickup today 14:00, Old City Tzfat, 2 passengers',
      total: 'about 650 NIS, pay the driver in cash' } }] };
  if (!noTools && /confirmed order #(\d+)/i.test(t)) {
    const oid = Number(/confirmed order #(\d+)/i.exec(t)[1]);
    return { text: '', calls: [{ id, name: 'order_placed', args: { order_id: oid,
      confirmation: 'Booked with Tzfat Taxi, pickup today 14:00, pay the driver about 650 NIS in cash.' } }] };
  }
  if (/weather in tzfat/i.test(t) && /bus to jerusalem/i.test(JSON.stringify(items)) && /different/i.test(JSON.stringify(items)))
    return { text: 'Egged line 982 Tzfat to Jerusalem, next bus 13:30.\n---ANSWER---\nWeather in Tzfat today: sunny, about 18 degrees.', calls: [] };
  if (/part two/i.test(t) && /part one/i.test(JSON.stringify(items)))
    return { text: 'One answer for both parts: part one and part two together.', calls: [] };
  return { text: 'echo: ' + t, calls: [] };
}
