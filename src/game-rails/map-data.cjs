'use strict';

// 铁道计划（rails）静态规则数据。原创虚构地图，不取材任何真实在售桌游的
// 地图、城市或美术。坐标仅供界面渲染使用，规则计算只依赖 from/to/color/length。
const CITIES = [
  { id: 'beigang', name: '北港', x: 120, y: 92 },
  { id: 'yunling', name: '云岭', x: 330, y: 58 },
  { id: 'cangyuan', name: '苍原', x: 560, y: 70 },
  { id: 'dongwang', name: '东望', x: 826, y: 84 },
  { id: 'tiegu', name: '铁谷', x: 200, y: 214 },
  { id: 'xinghu', name: '星湖', x: 430, y: 192 },
  { id: 'changqiao', name: '长桥', x: 664, y: 204 },
  { id: 'fengxia', name: '风峡', x: 902, y: 196 },
  { id: 'shimen', name: '石门', x: 116, y: 344 },
  { id: 'qingmai', name: '青麦', x: 352, y: 332 },
  { id: 'tongshan', name: '铜山', x: 592, y: 330 },
  { id: 'baitan', name: '白滩', x: 836, y: 322 },
  { id: 'yanze', name: '盐泽', x: 198, y: 474 },
  { id: 'shazhou', name: '沙洲', x: 432, y: 470 },
  { id: 'mulin', name: '暮林', x: 662, y: 474 },
  { id: 'luoxia', name: '落霞', x: 884, y: 470 },
  { id: 'jinsui', name: '金穗', x: 326, y: 584 },
  { id: 'nanping', name: '南屏', x: 622, y: 582 }
];

const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'black', 'white', 'gray'];
// 灰色线路不固定颜色，用任一单色车皮（可混机车）支付。
const ROUTES = [
  { id: 'r01', from: 'beigang', to: 'yunling', color: 'blue', length: 2 },
  { id: 'r02', from: 'yunling', to: 'cangyuan', color: 'green', length: 2 },
  { id: 'r03', from: 'cangyuan', to: 'dongwang', color: 'white', length: 2 },
  { id: 'r04', from: 'dongwang', to: 'fengxia', color: 'black', length: 1 },
  { id: 'r05', from: 'beigang', to: 'tiegu', color: 'orange', length: 2 },
  { id: 'r06', from: 'yunling', to: 'tiegu', color: 'yellow', length: 1 },
  { id: 'r07', from: 'yunling', to: 'xinghu', color: 'purple', length: 2 },
  { id: 'r08', from: 'cangyuan', to: 'xinghu', color: 'white', length: 2 },
  { id: 'r09', from: 'cangyuan', to: 'changqiao', color: 'red', length: 2 },
  { id: 'r10', from: 'dongwang', to: 'changqiao', color: 'green', length: 2 },
  { id: 'r11', from: 'fengxia', to: 'changqiao', color: 'orange', length: 3 },
  { id: 'r12', from: 'tiegu', to: 'shimen', color: 'blue', length: 2 },
  { id: 'r13', from: 'tiegu', to: 'qingmai', color: 'red', length: 2 },
  { id: 'r14', from: 'xinghu', to: 'qingmai', color: 'yellow', length: 2 },
  { id: 'r15', from: 'xinghu', to: 'tongshan', color: 'green', length: 3 },
  { id: 'r16', from: 'changqiao', to: 'tongshan', color: 'blue', length: 1 },
  { id: 'r17', from: 'changqiao', to: 'baitan', color: 'purple', length: 2 },
  { id: 'r18', from: 'fengxia', to: 'baitan', color: 'yellow', length: 2 },
  { id: 'r19', from: 'shimen', to: 'yanze', color: 'gray', length: 2 },
  { id: 'r20', from: 'shimen', to: 'qingmai', color: 'purple', length: 3 },
  { id: 'r21', from: 'qingmai', to: 'shazhou', color: 'white', length: 2 },
  { id: 'r22', from: 'qingmai', to: 'yanze', color: 'orange', length: 2 },
  { id: 'r23', from: 'tongshan', to: 'mulin', color: 'black', length: 2 },
  { id: 'r24', from: 'tongshan', to: 'baitan', color: 'gray', length: 2 },
  { id: 'r25', from: 'baitan', to: 'luoxia', color: 'green', length: 2 },
  { id: 'r26', from: 'yanze', to: 'jinsui', color: 'yellow', length: 2 },
  { id: 'r27', from: 'shazhou', to: 'jinsui', color: 'blue', length: 2 },
  { id: 'r28', from: 'shazhou', to: 'mulin', color: 'red', length: 3 },
  { id: 'r29', from: 'mulin', to: 'nanping', color: 'green', length: 1 },
  { id: 'r30', from: 'mulin', to: 'luoxia', color: 'purple', length: 2 },
  { id: 'r31', from: 'jinsui', to: 'nanping', color: 'black', length: 2 },
  { id: 'r32', from: 'luoxia', to: 'nanping', color: 'white', length: 2 },
  { id: 'r33', from: 'tongshan', to: 'shazhou', color: 'orange', length: 1 }
];

const TICKETS = [
  { id: 't01', from: 'beigang', to: 'dongwang', points: 10 },
  { id: 't02', from: 'beigang', to: 'nanping', points: 12 },
  { id: 't03', from: 'yunling', to: 'baitan', points: 8 },
  { id: 't04', from: 'yunling', to: 'jinsui', points: 10 },
  { id: 't05', from: 'cangyuan', to: 'yanze', points: 10 },
  { id: 't06', from: 'dongwang', to: 'shimen', points: 12 },
  { id: 't07', from: 'fengxia', to: 'tiegu', points: 8 },
  { id: 't08', from: 'fengxia', to: 'jinsui', points: 11 },
  { id: 't09', from: 'tiegu', to: 'luoxia', points: 10 },
  { id: 't10', from: 'shimen', to: 'mulin', points: 9 },
  { id: 't11', from: 'shimen', to: 'nanping', points: 10 },
  { id: 't12', from: 'xinghu', to: 'luoxia', points: 9 },
  { id: 't13', from: 'changqiao', to: 'yanze', points: 9 },
  { id: 't14', from: 'qingmai', to: 'baitan', points: 8 },
  { id: 't15', from: 'qingmai', to: 'nanping', points: 8 },
  { id: 't16', from: 'tongshan', to: 'beigang', points: 11 },
  { id: 't17', from: 'yanze', to: 'dongwang', points: 13 },
  { id: 't18', from: 'shazhou', to: 'beigang', points: 9 },
  { id: 't19', from: 'jinsui', to: 'fengxia', points: 12 },
  { id: 't20', from: 'nanping', to: 'yunling', points: 9 },
  { id: 't21', from: 'baitan', to: 'shimen', points: 11 },
  { id: 't22', from: 'luoxia', to: 'yunling', points: 12 },
  { id: 't23', from: 'xinghu', to: 'nanping', points: 7 },
  { id: 't24', from: 'yanze', to: 'baitan', points: 10 }
];

// 车皮牌堆：8 色 × 10 + 8 机车 = 88。牌 id 0–79 为色卡（十张一色），
// 80–87 为机车。洗牌只发生在开局与弃牌重洗，全部由种子驱动的状态内生成器完成。
const CARDS_PER_COLOR = 10;
const LOCOMOTIVE_CARDS = 8;
const TRAINS_PER_PLAYER = 20;
const MARKET_SIZE = 5;
const START_HAND = 4;
const DRAFT_OFFER = 3;
const DRAFT_MIN_KEEP = 2;
const TICKET_OFFER = 2;
const TICKET_MIN_KEEP = 1;
// 里程得分（按线路长度），以及全场最长连续铁路奖励。
const ROUTE_SCORE = { 1: 1, 2: 2, 3: 4, 4: 7 };
const LONGEST_PATH_BONUS = 8;
// 面上 3 张机车时弃置整排重补，避免市场死锁。
const MARKET_LOCO_LIMIT = 3;

const cityById = Object.fromEntries(CITIES.map(c => [c.id, c]));
const routeById = Object.fromEntries(ROUTES.map(r => [r.id, r]));
const ticketById = Object.fromEntries(TICKETS.map(t => [t.id, t]));
const cityName = id => cityById[id]?.name || id;
module.exports = { CITIES, ROUTES, TICKETS, COLORS, CARDS_PER_COLOR, LOCOMOTIVE_CARDS, TRAINS_PER_PLAYER,
  MARKET_SIZE, START_HAND, DRAFT_OFFER, DRAFT_MIN_KEEP, TICKET_OFFER, TICKET_MIN_KEEP,
  ROUTE_SCORE, LONGEST_PATH_BONUS, MARKET_LOCO_LIMIT, cityById, routeById, ticketById, cityName };
