'use strict';

// 大富翁（tycoon）静态规则数据：原创 24 格环形棋盘（8×6 外圈），
// 经营策略类：买卖、升级、收租、工资、机会卡与税费。不取材任何在售桌游的
// 地名与美术。坐标只供界面渲染，规则计算只依赖 kind/group/price 等字段。
const KINDS = { start: 'start', prop: 'prop', event: 'event', bonus: 'bonus', fee: 'fee', tax: 'tax' };
const GROUPS = [
  { id: 'market', name: '集市街', color: 'brown' },
  { id: 'harbor', name: '码头巷', color: 'cyan' },
  { id: 'clock', name: '钟楼区', color: 'magenta' },
  { id: 'campus', name: '大学城', color: 'green' },
  { id: 'finance', name: '金融城', color: 'gold' }
];
const TILES = [
  { index: 0, kind: 'start', name: '起点' },
  { index: 1, kind: 'prop', group: 'market', name: '早市摊位', price: 80 },
  { index: 2, kind: 'prop', group: 'market', name: '杂货铺', price: 90 },
  { index: 3, kind: 'prop', group: 'market', name: '老字号', price: 100 },
  { index: 4, kind: 'event', name: '机会' },
  { index: 5, kind: 'prop', group: 'harbor', name: '鱼市码头', price: 140 },
  { index: 6, kind: 'prop', group: 'harbor', name: '货运仓', price: 160 },
  { index: 7, kind: 'bonus', name: '红利角', amount: 150 },
  { index: 8, kind: 'prop', group: 'harbor', name: '候船厅', price: 180 },
  { index: 9, kind: 'prop', group: 'clock', name: '钟楼书房', price: 220 },
  { index: 10, kind: 'event', name: '机会' },
  { index: 11, kind: 'prop', group: 'clock', name: '邮局大楼', price: 240 },
  { index: 12, kind: 'prop', group: 'clock', name: '市政厅', price: 260 },
  { index: 13, kind: 'event', name: '机会广场' },
  { index: 14, kind: 'prop', group: 'campus', name: '临湖宿舍', price: 300 },
  { index: 15, kind: 'prop', group: 'campus', name: '实验工场', price: 320 },
  { index: 16, kind: 'fee', name: '保险费', amount: 120 },
  { index: 17, kind: 'prop', group: 'campus', name: '书院酒店', price: 340 },
  { index: 18, kind: 'prop', group: 'finance', name: '会展中心', price: 380 },
  { index: 19, kind: 'fee', name: '商会年费', amount: 100 },
  { index: 20, kind: 'tax', name: '税务局', rate: 12, min: 40 },
  { index: 21, kind: 'prop', group: 'finance', name: '证交所', price: 420 },
  { index: 22, kind: 'prop', group: 'finance', name: '环球银行', price: 460 },
  { index: 23, kind: 'event', name: '机会' }
];
// 机会卡（种子洗牌，顺序隐藏）：正负现金流为主，重置位一次。
const EVENTS = [
  { id: 'e01', text: '市集分红', cash: 150 },
  { id: 'e02', text: '设备维修', cash: -110 },
  { id: 'e03', text: '创业大奖', cash: 220 },
  { id: 'e04', text: '请客答谢', cash: -50, perRival: 50 },
  { id: 'e05', text: '回到起点领薪', moveTo: 0 },
  { id: 'e06', text: '天使投资到账', cash: 100 },
  { id: 'e07', text: '机房故障', cash: -160 },
  { id: 'e08', text: '积分兑换', cash: 80 }
];
const PROPERTIES = Object.freeze(TILES.filter(t => t.kind === 'prop'));
const tileByIndex = Object.fromEntries(TILES.map(t => [t.index, t]));
const RENT_RATE = 0.3;            // 基础租金 = 地价 × 30%，向上取整
const UPGRADE_COST_RATE = 0.5;    // 每级升价 = 地价 × 50%
const UPGRADE_MAX = 3;
const GROUP_MULT = 2;             // 拿下同色全部地块时租金 ×2
const START_CASH = 1500;
const SALARY = 200;               // 经过或落在起点
const ROUNDS = 15;                // 固定回合数后结算
const DICE_SIDES = 6;
module.exports = { TILES, GROUPS, EVENTS, PROPERTIES, KINDS, tileByIndex,
  RENT_RATE, UPGRADE_COST_RATE, UPGRADE_MAX, GROUP_MULT, START_CASH, SALARY, ROUNDS, DICE_SIDES };
