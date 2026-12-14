// sRGB 채널을 선형화한 후 OKLab 좌표로 변환합니다.
export function toOklab(hex: string) {
  const [r, g, b] = [1, 3, 5].map(offset => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    whiteContrast: 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05),
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

type Point = ReturnType<typeof toOklab>;

export function colorDistance(first: Point, second: Point) {
  return Math.hypot(first.L - second.L, first.a - second.a, first.b - second.b);
}
