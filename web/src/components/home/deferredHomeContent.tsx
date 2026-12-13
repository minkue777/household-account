'use client';

import { Component, type ComponentType, type ReactNode } from 'react';

interface DeferredState<Props extends object> {
  Content: ComponentType<Props> | undefined;
  failed: boolean;
}

/** 각 기능의 첫 사용 때만 로드하며 실패해도 나머지 홈과 입력 상태를 보존합니다. */
export function deferHomeContent<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  label: string,
  fallback: ReactNode = (
    <div role="status" aria-busy="true" className="my-3 rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500">
      {label} 화면을 불러오는 중입니다.
    </div>
  ),
) {
  let resolved: ComponentType<Props> | undefined;
  let pending: Promise<void> | undefined;
  const prepare = async () => {
    resolved = (await load()).default;
  };

  return class DeferredHomeContent extends Component<Props, DeferredState<Props>> {
    state: DeferredState<Props> = { Content: resolved, failed: false };

    static preload(): Promise<void> {
      return pending ??= prepare().catch(error => {
        pending = undefined;
        throw error;
      });
    }

    componentDidMount() {
      if (!this.state.Content) this.loadContent();
    }

    private loadContent() {
      // 첫 클릭에도 Suspense의 전환 대기 없이 준비된 코드를 바로 표시한다.
      void DeferredHomeContent.preload().then(
        () => this.setState({ Content: resolved }),
        () => this.setState({ failed: true }),
      );
    }

    static getDerivedStateFromError() {
      return { failed: true };
    }

    retry = () => {
      this.setState({ Content: resolved, failed: false });
      if (!resolved) this.loadContent();
    };

    render() {
      if (this.state.failed) {
        return (
          <div role="alert" className="my-3 rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
            <p>{label} 화면을 불러오지 못했습니다.</p>
            <button type="button" onClick={this.retry} className="mt-2 rounded-lg border border-slate-300 px-3 py-2">
              다시 시도
            </button>
          </div>
        );
      }
      const { Content } = this.state;
      return Content ? <Content {...this.props} /> : fallback;
    }
  };
}
