// The decoy vault behind the duress PIN (docs/SPEC.md, section D): a few weeks of dull, ordinary chats
// and notes, made fresh on this device when the PIN is set.
//
// The goal is to look like a real, boring account and to keep someone reading for a while, without
// anything that looks generated: a handful of people, one group, everyday topics, uneven gaps between
// days. Nothing here comes from the real vault except the profile name and settings, which have to
// match or the decoy gives itself away.

import * as C from './crypto.js';
import { randomBytes, b64u } from './bytes.js';
import { backupContents, restoreOps } from './backup.js';

const DAY = 86400e3, MIN = 60e3;

// ---------- what people say ----------
// An episode is one exchange on one day: lines of [who, text]. who: 'm' me, 't' them, or in the group
// a member index (1-4). {x} picks from the pools below, the same pick for the whole episode.

const POOLS = {
  dish: ['casserole dish', 'big pot', 'pie plate', 'slow cooker', 'cake carrier'],
  food: ['tacos', 'pizza', 'chili', 'stir fry', 'pasta', 'burgers', 'soup'],
  day: ['Saturday', 'Sunday', 'Friday', 'Thursday'],
  time: ['2', '3', '10', '11', '1:30', '4'],
  show: ['the new season', 'that documentary', 'the baking show', 'the detective one', 'the space one'],
  store: ['Costco', 'Target', 'the hardware store', 'Trader Joe\'s', 'Walmart'],
  thing: ['charger', 'jacket', 'umbrella', 'water bottle', 'sunglasses'],
  team: ['Bears', 'Packers', 'Lions', 'Vikings', 'Giants'],
  player: ['my kicker', 'my QB', 'my tight end', 'my WR2', 'the Bills defense'],
};

const MOM = [
  [['t', 'Your cousin had the baby! A girl'], ['m', 'Aww! Tell them congrats'], ['t', 'I will. Pictures soon'], ['t', 'She has so much hair']],
  [['t', 'Do you want the leftover {food}'], ['m', 'Always'], ['t', 'I\'ll put it in the freezer for you']],
  [['t', 'Is it supposed to snow {day}?'], ['m', 'A little, nothing big'], ['t', 'Ok I\'ll still go to the store early']],
  [['t', 'Your dad wants to know if you still have his drill'], ['m', 'Yes, sorry'], ['t', 'He says keep it till you\'re done'], ['m', 'I\'ll bring it {day}']],
  [['t', 'How was work'], ['m', 'Long'], ['t', 'Get some rest'], ['m', 'Going to bed early']],
  [['t', 'The church sale is {day} if you want to come'], ['m', 'Maybe, what time'], ['t', '9 to 1'], ['m', 'I\'ll see']],
  [['t', 'Can you show me how to share photos again'], ['m', 'Tap the square with the arrow, then pick my name'], ['t', 'Ok I think it worked'], ['m', 'Got them']],
  [['t', 'Happy Sunday'], ['m', 'Happy Sunday'], ['t', 'Did you eat'], ['m', 'Yes mom']],
  [['t', 'Don\'t forget Grandpa\'s card'], ['m', 'Mailed it yesterday'], ['t', 'Good']],
  [['t', 'The vet said Biscuit needs to lose weight'], ['m', 'Lol poor guy'], ['t', 'No more cheese for him']],
  [['t', 'Did you ever find my {dish}?'], ['m', 'It\'s in my cabinet, I keep forgetting it'], ['t', 'No rush. Just need it before Thanksgiving'], ['m', 'I\'ll bring it {day}'], ['t', '👍']],
  [['t', 'The garage door is making that noise again'], ['m', 'The grinding one?'], ['t', 'Yes. Your dad says it\'s fine'], ['m', 'It\'s probably the rollers. I can look at it this weekend'], ['t', 'Thank you honey'], ['t', 'Bring a jacket it\'s cold out here']],
  [['t', 'Are you coming {day}?'], ['m', 'Yes, around noon'], ['t', 'I\'m making {food}'], ['m', 'Perfect'], ['t', 'Can you pick up ice on the way'], ['m', 'Sure']],
  [['m', 'Made it home'], ['t', 'Good. Thanks for coming'], ['t', 'You left your {thing} here'], ['m', 'Ugh. I\'ll get it next time']],
  [['t', 'Call me when you get a minute, nothing urgent'], ['m', 'Calling after work'], ['t', 'Ok']],
  [['t', 'Aunt Linda says hi'], ['m', 'Hi Aunt Linda'], ['t', 'She wants to know if you\'re still at the same job'], ['m', 'Yep, same place'], ['t', 'I told her']],
  [['t', 'Did you get your flu shot'], ['m', 'Not yet'], ['t', 'The pharmacy by me has no wait'], ['m', 'Ok I\'ll go this week']],
  [['t', 'Is this the right number for the plumber? 555-0142'], ['m', 'That\'s the one we used last time yes'], ['t', 'Thank you']],
  [['t', 'Watching {show}, have you seen it'], ['m', 'Only the first episode'], ['t', 'It gets better'], ['m', 'I\'ll keep going']],
  [['m', 'Do you still want the old bookshelf?'], ['t', 'Yes if you don\'t need it'], ['m', 'I can drop it off {day}'], ['t', 'Great, call before you come']],
];

const WORK = [
  [['t', 'Did you see the email from IT'], ['m', 'The password thing?'], ['t', 'Yeah, every 90 days now'], ['m', 'Great']],
  [['t', 'Can you look at my slides before {time}?'], ['m', 'Send them over'], ['t', 'Sent, it\'s the one with the chart'], ['m', 'Looks good, one typo on slide 4'], ['t', 'Thanks']],
  [['m', 'Working from home today, kid is sick'], ['t', 'Hope they feel better'], ['m', 'Thanks, I\'m on chat if you need me']],
  [['t', 'Anyone ordering coffee?'], ['m', 'Medium iced, please'], ['t', 'Got it']],
  [['t', 'The client wants it by Friday now'], ['m', 'Friday?? It was the 20th'], ['t', 'I know'], ['m', 'Ok, we can make it if we skip the extra stuff']],
  [['t', 'You going to the training thing {day}?'], ['m', 'Have to'], ['t', 'Same, save me a seat']],
  [['t', 'Fire drill at 10, fyi'], ['m', 'Thanks for the warning']],
  [['m', 'Do you have the login for the shared drive'], ['t', 'Ask Karen, she reset it'], ['m', 'Ok']],
  [['t', 'Taking Friday off, can you watch the inbox'], ['m', 'Sure, anything I should know about'], ['t', 'Just the vendor invoice, should be quiet'], ['m', 'Enjoy']],
  [['t', 'Your badge was on the printer'], ['m', 'Oh no, thank you'], ['t', 'Left it on your desk']],
  [['t', 'Can we move the 2pm to 3?'], ['m', 'Works for me'], ['t', 'Thanks, I\'ll update the invite']],
  [['t', 'Are you in today?'], ['m', 'Yep, in by 9'], ['t', 'Cool, grab me when you get here']],
  [['t', 'Did the numbers from last week ever come back?'], ['m', 'Not yet, I pinged them again this morning'], ['t', 'Ok let me know']],
  [['m', 'Running 10 min late, traffic'], ['t', 'No worries']],
  [['t', 'Lunch?'], ['m', 'Sure, {food}?'], ['t', 'Yeah 12:30'], ['m', '👍']],
  [['t', 'Printer on 3 is jammed again'], ['m', 'Of course it is'], ['t', 'I put in a ticket']],
  [['t', 'Can you cover the {time} call tomorrow? I have a dentist thing'], ['m', 'Yeah I got it'], ['t', 'You\'re the best'], ['m', 'Send me the notes from last time'], ['t', 'Sent']],
  [['t', 'Heads up, the review got pushed to next week'], ['m', 'Good, I needed the time'], ['t', 'Same']],
  [['m', 'Is the parking garage open today?'], ['t', 'Only the lower level'], ['m', 'Thanks']],
  [['t', 'Who\'s bringing stuff for Friday'], ['m', 'I signed up for drinks'], ['t', 'I\'ll do chips then']],
];

const FRIEND = [
  [['t', 'Trivia Tuesday?'], ['m', 'I\'m in'], ['t', 'Same table as last time'], ['m', 'We need a better team name']],
  [['t', 'Look at this dog'], ['m', 'What dog'], ['t', 'Forgot to send it lol'], ['t', 'Anyway it was a good dog']],
  [['m', 'Do you know a good mechanic'], ['t', 'The one on 5th is fine'], ['m', 'Thanks']],
  [['t', 'We\'re doing {food} {day}, come by'], ['m', 'What can I bring'], ['t', 'Just yourself. Maybe drinks'], ['m', 'Deal']],
  [['t', 'Running is so hard'], ['m', 'You signed up for the 5k'], ['t', 'Don\'t remind me']],
  [['m', 'Thanks for the help moving'], ['t', 'Anytime. My back hates you'], ['m', 'Pizza is on me next time']],
  [['t', 'Hiking {day}?'], ['m', 'If it doesn\'t rain'], ['t', 'It will not rain'], ['m', 'Famous last words']],
  [['t', 'Did you ever finish that puzzle'], ['m', '3 pieces missing'], ['t', 'Classic']],
  [['t', 'You still up for {day}?'], ['m', 'Yeah, what time'], ['t', '{time}ish?'], ['m', 'Works'], ['t', 'I\'ll text when I\'m leaving']],
  [['t', 'Did you watch {show}'], ['m', 'Halfway through'], ['t', 'No spoilers then'], ['m', 'Don\'t you dare']],
  [['m', 'Going to {store}, need anything?'], ['t', 'Nah I\'m good'], ['m', 'Ok']],
  [['t', 'Gym tomorrow morning?'], ['m', 'If I wake up'], ['t', 'Lol 6:30'], ['m', 'Ugh fine']],
  [['t', 'Found your {thing} in my car'], ['m', 'Wondered where that went'], ['t', 'I\'ll bring it next time']],
  [['m', 'That place we went last time closed'], ['t', 'Nooo'], ['t', 'Their {food} was so good'], ['m', 'I know']],
  [['t', 'Happy Friday'], ['m', 'Finally'], ['t', 'Any plans'], ['m', 'Couch'], ['t', 'Same']],
  [['t', 'Can I borrow your ladder this weekend'], ['m', 'Sure, it\'s in the garage'], ['t', 'Thanks, I\'ll grab it {day}']],
  [['m', 'Game starts at 7 right?'], ['t', '7:20'], ['m', 'Ok cool']],
];

const SIBLING = [
  [['t', 'What are we getting Mom for her birthday'], ['m', 'No idea. She said she doesn\'t want anything'], ['t', 'She always says that'], ['m', 'Maybe a new {dish}?'], ['t', 'Boring but ok'], ['t', 'Let\'s split it']],
  [['t', 'Are you going {day}?'], ['m', 'Yeah, you?'], ['t', 'Probably late'], ['m', 'Ok']],
  [['t', 'Can you send me the photo from last weekend'], ['m', 'Which one'], ['t', 'The one with the dog'], ['m', 'I\'ll look for it tonight']],
  [['m', 'Did you call the insurance people'], ['t', 'On hold for 40 minutes then gave up'], ['m', 'Classic'], ['t', 'Trying again tomorrow']],
  [['t', 'Mom keeps asking about the garage door'], ['m', 'I\'m looking at it this weekend'], ['t', 'Good luck']],
  [['t', 'Netflix password changed?'], ['m', 'Not by me'], ['t', 'Weird, works now']],
  [['m', 'Happy birthday!!'], ['t', 'Thank you!!'], ['m', 'Old'], ['t', 'Rude']],
];

const LANDLORD = [
  [['t', 'Hi, the water will be off Tuesday 9 to 11 for the boiler'], ['m', 'Ok thanks for the heads up']],
  [['m', 'Hi, the kitchen faucet is dripping again'], ['t', 'I\'ll send someone {day}'], ['m', 'Thank you']],
  [['t', 'Reminder that rent goes up to the new amount next month'], ['m', 'Got it']],
  [['t', 'There\'s a package for you in the office'], ['m', 'Thanks, I\'ll grab it tonight']],
  [['t', 'Pest control is coming Thursday, please clear under the sink'], ['m', 'Will do']],
];

// The group. Members 1-4 are other people; 'm' is me.
const LEAGUE = [
  [[3, 'Who is starting {player}'], [1, 'Bench him'], ['m', 'Start him'], [2, 'Flip a coin']],
  [[4, 'Thursday games are a scam'], [2, 'Every week'], ['m', 'Lost by 2 points'], [1, 'Pain']],
  [[1, 'Trophy is at my place if anyone wants to visit it'], [3, 'Not for long'], [4, 'Lol']],
  [[2, 'Anyone want {player}'], ['m', 'For what'], [2, 'Your kicker'], ['m', 'Hard pass']],
  [[3, 'Group dinner {day}?'], [1, 'I\'m in'], [2, 'In'], ['m', 'Maybe'], [4, 'Where']],
  [[4, '{team} game was brutal'], [1, 'Turned it off at halftime'], ['m', 'Same']],
  [[1, 'Waiver deadline is tonight'], [2, 'Who are we picking up'], [3, 'Not telling you'], ['m', 'Lol']],
  [[2, 'That trade was robbery'], [1, 'It was fair'], [4, 'It was not fair'], ['m', 'Veto'], [1, 'No veto in this league']],
  [[3, '{player} just got hurt'], [2, 'Rip'], ['m', 'Pick up the backup'], [3, 'Already did']],
  [[1, 'Draft is {day} at {time}'], [4, 'Online or in person'], [1, 'In person, my place'], ['m', 'I\'ll bring {food}'], [2, '🔥']],
  [[4, 'Who has the {team} defense'], ['m', 'Me'], [4, 'Want to trade'], ['m', 'No']],
  [['m', 'Did anyone set their lineup'], [2, 'Forgot again'], [3, 'Auto draft gang'], [1, 'Unbelievable']],
  [[2, 'Last place buys dinner, right?'], [1, 'That was the rule'], [3, 'I don\'t remember agreeing to that'], [4, 'You did']],
  [[1, 'Week 12 power rankings: 1. me'], [2, 'Boo'], ['m', 'Bold'], [4, 'Wait for Sunday']],
];

// ---------- names ----------

const pick = (rand, list) => list[Math.floor(rand() * list.length) % list.length];
const shuffle = (rand, list) => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const COWORKERS = ['Mike', 'Dave', 'Chris', 'Jen', 'Sarah', 'Kevin', 'Lisa'];
const FRIENDS = ['Josh', 'Matt', 'Katie', 'Nick', 'Emily', 'Ryan', 'Megan'];
const SIBLINGS = ['Jess', 'Danny', 'Amy', 'Rob', 'Kelly'];
const LANDLORDS = ['Building office', 'Steve (landlord)', 'Property manager'];
const LEAGUERS = ['Tyler', 'Brandon', 'Marcus', 'Greg', 'Andy', 'Jake', 'Luis'];

// ---------- notes ----------

const NOTES = [
  { kind: 'list', title: 'Groceries', items: [['Milk', 0], ['Eggs', 1], ['Bread', 0], ['Coffee', 0], ['Bananas', 1], ['Chicken thighs', 0], ['Paper towels', 0], ['Dish soap', 1], ['Onions', 0], ['Shredded cheese', 0]] },
  { kind: 'note', title: 'Car', body: 'Oil change at 48,200 mi (synthetic 0W-20)\nNext one around 53,000\nTires rotated in September\nFront brakes soon, the shop said maybe spring\nWiper blades: 26" driver, 16" passenger\nRegistration renews in March' },
  { kind: 'list', title: 'To do', items: [['Return library books', 1], ['Look at Mom\'s garage door', 0], ['Flu shot', 0], ['Call about the insurance bill', 0], ['Renew passport', 0], ['Change furnace filter', 1]] },
  { kind: 'note', title: 'Gift ideas', body: 'Mom: new casserole dish? the blue one\nDad: flannel, size L\nKids: lego set, the space one\nWhite elephant at work, $25 limit' },
  { kind: 'note', title: 'Books and shows', body: 'Finish the detective one\nThe space one, season 2\nThat cooking documentary Katie mentioned\nBook club: chapter 9 by the 15th' },
];

// ---------- building it ----------

const newId = () => b64u(randomBytes(16));

/** Where the decoy keeps what it needs to grow: { at, roles: { cid: role }, used: { cid: [episode index] }, iks }. */
export const STATE_KEY = 'decoy';

/**
 * The address of the decoy's made-up people. Each gets a session of its own (a ratchet under random keys
 * nobody holds) so their chats look connected, as in a real account. In the decoy, the outbox treats
 * this address as delivered without sending anything (core/messenger.js, #flush).
 */
export const DECOY_RELAY = 'https://decoy.invalid';

const fakeSession = () => ({
  peer: { relay: DECOY_RELAY, sid: b64u(randomBytes(16)), tok: b64u(randomBytes(16)) },
  myTok: b64u(randomBytes(16)),
  ratchet: C.initSender(randomBytes(32), randomBytes(64), C.genDH().pub),
});

// How often each kind of chat gets a new exchange, per week. Used for the first weeks and for top-ups.
const ROLES = {
  mom: { eps: MOM, perWeek: 1.6 },
  work: { eps: WORK, perWeek: 1.9 },
  friend: { eps: FRIEND, perWeek: 1.2 },
  sibling: { eps: SIBLING, perWeek: 0.8 },
  landlord: { eps: LANDLORD, perWeek: 0.5 },
  league: { eps: LEAGUE, perWeek: 1.5, group: true },
};
const HISTORY_DAYS = 42;     // how far back the first decoy goes
const MAX_GAP_DAYS = 60;     // a top-up after a long time only fills the most recent weeks
const UNREAD_HOURS = 8;      // messages from the last few hours come in unread, like a phone left alone

function fill(rand, text, chosen) {
  return text.replace(/\{(\w+)\}/g, (_, k) => (chosen[k] ??= pick(rand, POOLS[k] || [''])));
}

/** Episode indexes to use next: ones this chat has not had yet first, then the ones it had longest ago. */
function nextEpisodes(rand, count, used = []) {
  const fresh = shuffle(rand, [...Array(count.total).keys()].filter((i) => !used.includes(i)));
  return [...fresh, ...used].slice(0, count.n);
}

/** `n` random start times between `from` and `to` (ms), on different days, between 8 am and 9 pm, oldest first. */
function startTimes(rand, n, from, to) {
  const out = new Map();
  for (let tries = 0; out.size < n && tries < n * 20; tries++) {
    const d = new Date(from + rand() * (to - from)); d.setHours(0, 0, 0, 0);
    const t = d.getTime() + (8 + rand() * 13) * 60 * MIN;
    if (t > from && t < to) out.set(d.getTime(), t);
  }
  return [...out.values()].sort((a, b) => a - b);
}

/**
 * A start time in the last day, between 8 am and 9 pm and after `from`, leaving time for a reply before
 * `now`. Mostly in the last few hours, so it is often still unread. Null when there is no such time
 * (early in the morning, the last day may hold only yesterday evening; just after a top-up, nothing).
 */
function recentStart(rand, from, now) {
  const lo = Math.max(from, now - DAY), hi = now - 10 * MIN;
  for (let tries = 0; tries < 60; tries++) {
    const span = rand() < 0.7 ? UNREAD_HOURS * 3600e3 : DAY;
    const d = new Date(now - rand() * span); d.setHours(0, 0, 0, 0);
    const t = d.getTime() + (8 + rand() * 13) * 60 * MIN;
    if (t > lo && t < hi) return t;
  }
  return null;
}

/** A role, picked in proportion to how often its kind of chat gets messages. */
function busyPick(rand, roles) {
  const total = roles.reduce((x, [, r]) => x + ROLES[r].perWeek, 0);
  let x = rand() * total;
  for (const [key, r] of roles) if ((x -= ROLES[r].perWeek) < 0) return key;
  return roles[roles.length - 1]?.[0];
}

/** The messages of one exchange starting at `t`. Lines that would land in the future are left out. */
function exchange(rand, ep, t, now, who, group) {
  const out = [], vars = {};
  for (const [speaker, text] of ep) {
    t += (0.3 + rand() * (rand() < 0.2 ? 40 : 6)) * MIN;   // mostly quick replies, sometimes a long gap
    if (t >= now) break;
    const from = who(speaker);
    const m = { id: newId(), from, ts: Math.round(t), body: fill(rand, text, vars), reactions: {} };
    if (from === 'me') m.status = group ? 'sent' : 'read';
    else if (t < now - UNREAD_HOURS * 3600e3) m.read = true;
    if (!group && from === 'me' && rand() < 0.06) m.reactions.them = pick(rand, ['👍', '❤️', '😂']);
    out.push(m);
  }
  return out;
}

/** New messages for one chat between `from` and `now`, and the episode list it has now used. */
function grow(rand, role, used, from, now, who, recent = false) {
  const r = ROLES[role];
  const weeks = (now - from) / (7 * DAY);
  let n = Math.min(r.eps.length, Math.floor(r.perWeek * weeks + rand()));
  const fresh = recent ? recentStart(rand, from, now) : null;
  if (fresh) n = Math.max(n, 1);
  if (n < 1) return { msgs: [], used };
  const idx = nextEpisodes(rand, { total: r.eps.length, n }, used);
  const times = startTimes(rand, idx.length, from, now);
  // The chat picked to be recent gets its newest exchange in the last day, as a phone in use would have.
  if (fresh && !(times[times.length - 1] > now - DAY)) times[times.length - 1] = fresh;
  const msgs = times.flatMap((t, i) => exchange(rand, r.eps[idx[i]], t, now, who, r.group));
  return { msgs, used: [...used.filter((i) => !idx.includes(i)), ...idx] };
}

const preview = (m) => ({ id: m.id, ts: m.ts, text: m.body.slice(0, 200), from: m.from });
const groupWho = (iks) => (s) => (s === 'm' ? 'me' : iks[s - 1]);
const oneWho = (s) => (s === 'm' ? 'me' : 'them');

/**
 * The records of a new decoy vault, as `restoreOps` writes them: a new identity and mailbox, the given
 * profile name and settings, five people, one group and a few notes, about six weeks of history.
 * `rand` is for tests.
 */
export function decoyOps({ name = '', settings = {}, relay, now = Date.now(), rand = Math.random }) {
  const identity = C.genIdentity();
  const me = b64u(identity.pub);
  const from = now - HISTORY_DAYS * DAY;
  const people = [
    ['mom', 'Mom'], ['work', `${pick(rand, COWORKERS)} (work)`], ['friend', pick(rand, FRIENDS)],
    ['sibling', pick(rand, SIBLINGS)], ['landlord', pick(rand, LANDLORDS)],
  ];
  const state = { at: now, roles: {}, used: {}, iks: [] };
  const contacts = [], messages = [];
  const recent = busyPick(rand, [...people.map(([role], i) => [i, role]), ['group', 'league']]);
  for (const [i, [role, pname]] of people.entries()) {
    const id = newId();
    let msgs = [];
    for (let k = 0; !msgs.length && k < 5; k++) ({ msgs, used: state.used[id] } = grow(rand, role, [], from, now, oneWho, recent === i));
    state.roles[id] = role;
    contacts.push({
      id, ik: C.genIdentity().pub, name: pname.slice(0, 48), alias: '', verified: rand() < 0.4, ttl: 0,
      createdAt: (msgs[0]?.ts ?? from) - Math.round((1 + rand() * 30) * DAY), last: msgs.length ? preview(msgs[msgs.length - 1]) : null,
    });
    for (const m of msgs) messages.push([`${id}:${m.id}`, m]);
  }

  const gid = newId();
  const names = shuffle(rand, LEAGUERS).slice(0, 4);
  const leaguers = names.map(() => C.genIdentity().pub);
  const iks = leaguers.map(b64u);
  let gmsgs = [];
  for (let i = 0; !gmsgs.length && i < 5; i++) ({ msgs: gmsgs, used: state.used['g_' + gid] } = grow(rand, 'league', [], from, now, groupWho(iks), recent === 'group'));
  state.roles['g_' + gid] = 'league';
  state.iks = iks;
  const group = {
    gid, id: 'g_' + gid, name: 'Fantasy league', admin: iks[0], rev: 3, ttl: 0,
    members: [{ ik: iks[0], name: names[0] }, { ik: me, name }, ...iks.slice(1).map((ik, i) => ({ ik, name: names[i + 1] }))],
    createdAt: from - 20 * DAY, unread: 0, last: gmsgs.length ? preview(gmsgs[gmsgs.length - 1]) : null,
  };
  for (const m of gmsgs) messages.push([`g_${gid}:${m.id}`, m]);

  const notes = NOTES.map((n, i) => {
    const updatedAt = now - Math.round((0.5 + i * 3 + rand() * 4) * DAY);
    return {
      id: newId(), kind: n.kind, title: n.title, body: n.body || '',
      items: (n.items || []).map(([text, done]) => ({ id: newId(), text, done: !!done })),
      replies: [], files: [], createdAt: updatedAt - Math.round((5 + rand() * 40) * DAY), updatedAt,
      ...(i === 0 ? { pinned: true } : {}),
    };
  });

  // Through the same allow-list and checks as a restored backup, so the decoy has the shape of a real vault.
  const contents = backupContents({ identity, profile: { name }, settings, contacts, messages, groups: [[`group:${gid}`, group]], notes }, now);
  const ops = restoreOps(contents, relay, now).map((o) => (o.store === 'contacts' ? { ...o, value: { ...o.value, ...fakeSession() } } : o));
  // restoreOps marks everything read, which is right for a real backup. In the decoy, the last few hours'
  // messages from others are still unread, as they would be on a phone nobody has looked at since.
  const unread = new Map();
  for (const o of ops) {
    if (o.store !== 'messages' || o.value.from === 'me' || o.value.ts < now - UNREAD_HOURS * 3600e3) continue;
    delete o.value.read;
    const cid = o.key.slice(0, o.key.lastIndexOf(':'));
    unread.set(cid, (unread.get(cid) || 0) + 1);
  }
  for (const o of ops) {
    const cid = o.store === 'contacts' ? o.key : o.store === 'kv' && o.key.startsWith('group:') ? 'g_' + o.key.slice(6) : null;
    if (cid && unread.has(cid)) o.value = { ...o.value, unread: unread.get(cid) };
  }
  // As in a real group, the other members became contacts through it ("Met in Fantasy league").
  names.forEach((n, i) => {
    const id = newId();
    ops.push({ store: 'contacts', key: id, value: { id, ik: leaguers[i], name: n, alias: '', verified: false, ttl: 0, unread: 0, last: null, createdAt: group.createdAt + Math.round(rand() * DAY), via: gid, ...fakeSession() } });
  });
  // Many people pin someone close: about half the decoys have Mom pinned, from weeks ago.
  if (rand() < 0.5) {
    const o = ops.find((x) => x.store === 'contacts' && x.key === contacts[0].id);
    if (o) o.value = { ...o.value, pin: Math.round(from + rand() * 14 * DAY) };
  }
  // The "Unlock faster" card was dealt with long ago, as on most real phones; in the decoy it could only fail.
  return [...ops, { store: 'kv', key: STATE_KEY, value: state }, { store: 'kv', key: 'quick-unlock-asked', value: { at: from } }];
}

/**
 * Each time the decoy opens, add the chatter that would have happened since it was last opened, so it
 * never looks frozen on the day the PIN was set. Returns the writes to make (none when little time passed).
 * `get(store, key)` reads the decoy's records.
 */
export async function topUpOps(get, now = Date.now(), rand = Math.random) {
  const raw = await get('kv', STATE_KEY);
  if (!raw || typeof raw !== 'object' || !Number.isFinite(raw.at) || now - raw.at < 6 * 3600e3) return [];
  // Read the state defensively: a damaged part skips that chat instead of freezing the whole decoy.
  const iks = Array.isArray(raw.iks) ? raw.iks.filter((x) => typeof x === 'string') : [];
  const roles = Object.entries(raw.roles && typeof raw.roles === 'object' ? raw.roles : {}).filter(([cid, role]) => ROLES[role] && (!cid.startsWith('g_') || iks.length >= 4));
  const used = {};
  for (const [cid, role] of roles) {
    const u = raw.used?.[cid];
    used[cid] = Array.isArray(u) ? [...new Set(u.filter((i) => Number.isInteger(i) && i >= 0 && i < ROLES[role].eps.length))] : [];
  }
  const from = Math.max(Math.min(raw.at, now), now - MAX_GAP_DAYS * DAY);
  const recent = now - raw.at >= DAY ? busyPick(rand, roles) : null;
  const ops = [];
  for (const [cid, role] of roles) {
    try {
      const isGroup = cid.startsWith('g_');
      const key = isGroup ? 'group:' + cid.slice(2) : cid;
      const conv = await get(isGroup ? 'kv' : 'contacts', key);
      if (!conv || conv.left || conv.removed || conv.closed) continue;   // the person deleted or left it
      const { msgs, used: u } = grow(rand, role, used[cid], Math.max(from, conv.last?.ts || 0), now, isGroup ? groupWho(iks) : oneWho, recent === cid);
      used[cid] = u;
      if (!msgs.length) continue;
      const unread = msgs.filter((m) => m.from !== 'me' && !m.read).length;
      ops.push({ store: isGroup ? 'kv' : 'contacts', key, value: { ...conv, last: preview(msgs[msgs.length - 1]), unread: (conv.unread || 0) + unread } });
      for (const m of msgs) ops.push({ store: 'messages', key: `${cid}:${m.id}`, value: m });
    } catch { /* this chat is skipped this time */ }
  }
  ops.push({ store: 'kv', key: STATE_KEY, value: { ...raw, at: now, used, iks } });
  return ops;
}
