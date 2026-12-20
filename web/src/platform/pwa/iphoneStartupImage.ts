import night from '@/assets/startup-night.webp';

async function loadImage(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

function encodeImage(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      canvas.width = 0;
      if (!blob) return reject(new Error('Cannot encode startup image'));
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    }, 'image/jpeg', .9);
  });
}

// 공용 시작 화면과 같은 그림에 제목만 기기에서 그립니다. 가구명을 요청 주소나 파일에 넣지 않습니다.
export async function prepareIphoneStartupImage(name: string, signal: AbortSignal) {
  const links = document.querySelectorAll<HTMLLinkElement>('link[rel="apple-touch-startup-image"]');
  const fallback = Array.from(links).find(link =>
    link.getAttribute('href')?.startsWith('/launch/brand-') && window.matchMedia(link.media).matches
  );
  const publicImage = fallback?.getAttribute('href');
  if (!fallback || !publicImage || signal.aborted) return;

  const [scene, sky] = await Promise.all([loadImage(fallback.href), loadImage(night.src)]);
  if (signal.aborted) return;
  const canvas = document.createElement('canvas');
  const { naturalWidth: width, naturalHeight: height } = scene;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(scene, 0, 0);
  // 지원하는 세로 화면 모두에서 제목은 높이의 54~61% 안에 있고 부제는 그 아래에 있습니다.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, height * .54, width, height * .07);
  ctx.clip();
  ctx.drawImage(sky, 0, 0, width, height);
  ctx.restore();
  const scale = window.devicePixelRatio;
  const size = Math.min(width * .106, height * .0575, 44 * scale);
  ctx.font = `800 ${size}px ui-rounded, system-ui, sans-serif`;
  ctx.letterSpacing = `${size * -.045}px`;
  ctx.fillStyle = '#fffaf0';
  ctx.textAlign = 'center';
  const maxWidth = width - 48 * scale;
  let title = name;
  if (ctx.measureText(title).width > maxWidth) {
    title = '';
    for (const letter of name) {
      if (ctx.measureText(title + letter + '…').width > maxWidth) break;
      title += letter;
    }
    title += '…';
  }
  const metrics = ctx.measureText(title);
  const baseline = height * .574 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
  ctx.fillText(title, width / 2, baseline);

  // 같은 기기 규격에 두 장을 등록하면 공용 제목이 선택될 수 있습니다.
  // 기기에서 완성본을 열 수 있을 때만 해당 규격의 주소 하나를 교체합니다.
  const localImage = await encodeImage(canvas);
  if (signal.aborted || !localImage.startsWith('data:image/jpeg;')) return;
  const prepared = await loadImage(localImage);
  if (signal.aborted || prepared.naturalWidth !== width || prepared.naturalHeight !== height) return;
  fallback.setAttribute('href', localImage);
  signal.addEventListener('abort', () => fallback.setAttribute('href', publicImage), { once: true });
}
