export const trusted = ["shop"];
export const requests = [
  [1, "news", 2], [2, "news", 4], [3, "shop", 5], [4, "news", 9], [5, "news", 11], [6, "news", 12],
  [7, "shop", 13], [8, "shop", 14], [9, "news", 14], [10, "shop", 14], [11, "shop", 15], [12, "news", 31],
  [13, "shop", 23], [14, "shop", 25], [15, "shop", 26], [16, "news", 45], [17, "shop", 36], [18, "shop", 48],
  [19, "news", 62], [20, "shop", 49], [21, "news", 63], [22, "news", 64], [23, "shop", 61], [24, "news", 71],
  [25, "shop", 65], [26, "news", 72], [27, "news", 74], [28, "shop", 74], [29, "news", 91], [30, "news", 105],
]
  .map(([n, sender, t]) => ({ n, sender, t }))
  .sort((a, b) => a.t - b.t || a.n - b.n);
