import fs from 'node:fs';
import path from 'node:path';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import ConfirmDialog from '@/components/common/ConfirmDialog';

import {
  AppDialogProvider,
  useAppDialog,
} from '@/contexts/AppDialogContext';

const SOURCE_ROOT = path.resolve(process.cwd(), 'src');

function productionSources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') return [];
      return productionSources(fullPath);
    }
    if (!/\.(ts|tsx|js|jsx)$/.test(entry.name) || /\.test\./.test(entry.name)) return [];
    return [fullPath];
  });
}

function DialogHarness() {
  const { showAlert, showConfirm, showPrompt } = useAppDialog();
  return (
    <>
      <button onClick={() => void showAlert('저장하지 못했습니다.', '작업 실패')}>
        오류
      </button>
      <button
        onClick={() =>
          void showConfirm({
            title: '삭제 확인',
            message: '삭제할까요?',
            variant: 'danger',
          })
        }
      >
        확인
      </button>
      <button
        onClick={() =>
          void showPrompt({
            title: '이름 변경',
            message: '새 이름을 입력해 주세요.',
            initialValue: '기존 이름',
          })
        }
      >
        입력
      </button>
    </>
  );
}

describe('앱 내부 대화상자 계약', () => {
  test('삭제 확인은 취소에 초점을 두고, 뒤에 대기하던 입력창은 별도의 값으로 열린다', () => {
    render(<AppDialogProvider><DialogHarness /></AppDialogProvider>);
    fireEvent.click(screen.getByRole('button', { name: '확인' }));
    const cancel = screen.getByRole('button', { name: '취소' });
    expect(cancel).toHaveFocus();
    const openPrompt = screen.getByRole('button', { name: '입력' });
    fireEvent.click(openPrompt);
    fireEvent.click(openPrompt);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    fireEvent.keyDown(cancel, { key: 'Escape' });
    const input = screen.getByRole('textbox');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '첫 번째 이름' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '확인' }));
    expect(screen.getByRole('textbox')).toHaveValue('기존 이름');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('확인이 진행 중에는 취소와 중복 제출을 막고 마지막 창이 닫히면 스크롤을 복구한다', () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    const props = { title: '삭제 확인', message: '삭제할까요?', onConfirm, onCancel };
    const initialOverflow = document.body.style.overflow;
    const sheet = render(<ConfirmDialog {...props} isOpen />);
    const popup = render(<ConfirmDialog {...props} isOpen pending />);
    sheet.unmount();
    expect(document.body.style.overflow).toBe('hidden');
    expect(screen.getByRole('button', { name: '취소' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '확인' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.submit(screen.getByRole('dialog'));
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    popup.rerender(<ConfirmDialog {...props} isOpen error="삭제하지 못했습니다." />);
    expect(screen.getByRole('alert')).toHaveTextContent('삭제하지 못했습니다.');
    fireEvent.click(screen.getByRole('button', { name: '확인' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    popup.unmount();
    expect(document.body.style.overflow).toBe(initialOverflow);
  });

  test('운영 코드는 브라우저 기본 alert·confirm·prompt를 호출하거나 참조하지 않는다', () => {
    const violations = productionSources(SOURCE_ROOT).flatMap((filePath) => {
      const source = fs.readFileSync(filePath, 'utf8');
      const calls = [
        ...Array.from(source.matchAll(/\b(?:alert|confirm|prompt)\s*\(/g)),
        ...Array.from(source.matchAll(
          /\b(?:window|globalThis|self)(?:\.(?:alert|confirm|prompt)\b|\s*\[\s*['"`](?:alert|confirm|prompt)['"`]\s*\])/g
        )),
      ];
      return calls.map((match) => ({
        filePath: path.relative(SOURCE_ROOT, filePath),
        token: match[0],
      }));
    });

    expect(violations).toEqual([]);
  });

  test('오류·확인·텍스트 입력을 URL 없는 앱 Portal 대화상자로 표시한다', async () => {
    const nativeAlert = jest.spyOn(window, 'alert').mockImplementation(() => {});
    const nativeConfirm = jest.spyOn(window, 'confirm').mockImplementation(() => false);
    const nativePrompt = jest.spyOn(window, 'prompt').mockImplementation(() => null);

    render(
      <AppDialogProvider>
        <DialogHarness />
      </AppDialogProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: '오류' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('작업 실패');
    expect(screen.getByRole('dialog')).toHaveTextContent('저장하지 못했습니다.');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '확인' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '확인' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('삭제 확인');
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '입력' }));
    expect(screen.getByDisplayValue('기존 이름')).toBeInTheDocument();

    expect(nativeAlert).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(nativePrompt).not.toHaveBeenCalled();
    nativeAlert.mockRestore();
    nativeConfirm.mockRestore();
    nativePrompt.mockRestore();
  });
});
