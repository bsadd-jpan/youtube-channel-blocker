const count = 27;
const channel = "検証用チャンネル";
const live = {
  id: "fixture-live",
  channel,
  path: "/@fixture-live",
  audience: `${count} 人が視聴中`,
};

const control = {
  id: "fixture-control",
  channel: "検証用の対照チャンネル",
  path: "/@fixture-control",
  audience: "64 回視聴",
};

const viewerRows = [
  [live.audience, live.audience],
  [`${count} 人`, live.audience],
  ["128 watching", "128 watching"],
  [`${count}명이 시청 중`, `${count}명이 시청 중`],
  ["18 人正在观看", "18 人正在观看"],
];

module.exports = { live, control, viewerRows };
