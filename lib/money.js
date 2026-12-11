const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
module.exports = { round2 };
