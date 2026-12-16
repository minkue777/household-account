import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';

const events = ['focus', 'pageshow', 'online', ANDROID_NATIVE_RESUME_EVENT];

export function subscribeVisibleResume(refresh: () => void) {
  const resume = () => {
    if (document.visibilityState === 'visible') refresh();
  };
  document.addEventListener('visibilitychange', resume);
  for (const event of events) window.addEventListener(event, resume);
  return () => {
    document.removeEventListener('visibilitychange', resume);
    for (const event of events) window.removeEventListener(event, resume);
  };
}
