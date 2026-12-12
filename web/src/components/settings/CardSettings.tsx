'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import PaymentCardFace from './PaymentCardFace';
import SettingsSectionButton from './SettingsSectionButton';
import { useSettingsSectionExpansion } from './useSettingsSectionExpansion';
import { useSettingsMutation } from './useSettingsMutation';
import ConfirmDialog from '@/components/common/ConfirmDialog';
import ModalOverlay from '@/components/common/ModalOverlay';
import { Check, CreditCard, Plus, X } from 'lucide-react';
import {
  addRegisteredCard,
  deleteRegisteredCard,
  subscribeToRegisteredCards,
  updateRegisteredCard,
  updateRegisteredCardOrder,
} from '@/lib/registeredCardService';
import {
  NUMBERLESS_REGISTERED_CARD_LABELS,
  REGISTERED_CARD_LABELS,
  RegisteredCardLabel,
} from '@/types/registeredCard';
import { useHousehold } from '@/contexts/HouseholdContext';

interface CardSettingsProps {
  householdId?: string | null;
  ownerMemberId?: string | null;
  ownerName?: string | null;
}

interface CardItem {
  id: string;
  cardLabel: string;
  cardLastFour: string;
  orderIndex?: number;
  version: number;
  collectionVersion: number;
}

type CardTab = 'credit' | 'local' | 'simple';

const CARD_TAB_ITEMS: Array<{ key: CardTab; label: string }> = [
  { key: 'credit', label: '신용/체크카드' },
  { key: 'local', label: '지역화폐' },
  { key: 'simple', label: '간편결제' },
];

function getCardLabelTitle(tab: CardTab): string {
  switch (tab) {
    case 'local':
      return '지역화폐 종류';
    case 'simple':
      return '간편결제 종류';
    default:
      return '카드 종류';
  }
}

const CARD_NUMBER_HINT = '입력하지 않으면 해당 카드의 모든 결제를 가계부에 등록합니다.';

function getCardCategory(cardLabel: string): CardTab {
  if (isNumberlessLabel(cardLabel)) {
    return 'simple';
  }

  if (['대전사랑카드', '온누리상품권', '경기지역화폐', '세종지역화폐', '여민전'].includes(cardLabel)) {
    return 'local';
  }

  return 'credit';
}

function moveCard(cards: CardItem[], sourceId: string, targetId: string): CardItem[] {
  const sourceIndex = cards.findIndex((card) => card.id === sourceId);
  const targetIndex = cards.findIndex((card) => card.id === targetId);

  if (sourceIndex === -1 || targetIndex === -1 || sourceIndex === targetIndex) {
    return cards;
  }

  const nextCards = [...cards];
  const [movedCard] = nextCards.splice(sourceIndex, 1);
  nextCards.splice(targetIndex, 0, movedCard);
  return nextCards;
}

function formatCardDisplay(card: CardItem) {
  return card.cardLastFour ? `${card.cardLabel} (${card.cardLastFour})` : card.cardLabel;
}

function isNumberlessLabel(label: string) {
  return NUMBERLESS_REGISTERED_CARD_LABELS.has(label as RegisteredCardLabel);
}

export default function CardSettings(props: CardSettingsProps) {
  return <CardSettingsForm key={`${props.householdId}:${props.ownerMemberId}`} {...props} />;
}

function CardSettingsForm({
  householdId,
  ownerMemberId,
  ownerName,
}: CardSettingsProps) {
  const mutation = useSettingsMutation(`${householdId}:${ownerMemberId}`);
  const { remoteReadEpoch = 0 } = useHousehold();
  const [isOpen, setIsOpen] = useSettingsSectionExpansion();
  const [selectedTab, setSelectedTab] = useState<CardTab>('credit');
  const [isAdding, setIsAdding] = useState(false);
  const [selectedLabel, setSelectedLabel] = useState<RegisteredCardLabel>('삼성');
  const [cardLastFour, setCardLastFour] = useState('');
  const [cards, setCards] = useState<CardItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [editingCardVersion, setEditingCardVersion] = useState(1);
  const [pendingDeleteVersion, setPendingDeleteVersion] = useState(1);
  const [detailCardLastFour, setDetailCardLastFour] = useState('');
  const [isSavingDetail, setIsSavingDetail] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const cardsRef = useRef<CardItem[]>([]);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragStateRef = useRef<{ cardId: string; active: boolean; collectionVersion: number } | null>(null);
  const dragUnsubscribeRef = useRef<(() => void) | null>(null);
  const lastDragEndRef = useRef(0);

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    setLoadError('');

    const stop = subscribeToRegisteredCards(
      {
        householdId,
        ownerMemberId,
        legacyOwnerName: ownerName,
      },
      (nextCards) => {
        if (!active) return;
        setCards(
          nextCards.map((card) => ({
            id: card.id,
            cardLabel: card.cardLabel,
            cardLastFour: card.cardLastFour,
            orderIndex: card.orderIndex,
            version: card.version ?? 1,
            collectionVersion: card.collectionVersion ?? 0,
          }))
        );
        setLoadError('');
        setIsLoading(false);
      },
      () => {
        if (!active) return;
        setLoadError('카드 목록을 불러오지 못했습니다.');
        setIsLoading(false);
      }
    );
    return () => { active = false; stop(); };
  }, [householdId, ownerMemberId, ownerName, remoteReadEpoch]);

  useEffect(() => {
    cardsRef.current = cards;
  }, [cards]);

  useEffect(() => {
    if (!householdId || !ownerMemberId || !ownerName || cards.length === 0) {
      return;
    }

    if (!cards.some((card) => typeof card.orderIndex !== 'number')) {
      return;
    }

    void updateRegisteredCardOrder(cards.map((card) => card.id), cards[0].collectionVersion).catch(() => setLoadError('카드 순서를 저장하지 못했습니다. 목록을 확인해 주세요.'));
  }, [cards, householdId, ownerMemberId, ownerName]);

  const hidesCardNumber = isNumberlessLabel(selectedLabel);
  const selectedCard = cards.find((card) => card.id === selectedCardId) ?? null;
  const pendingDeleteCard = cards.find((card) => card.id === pendingDeleteId) ?? null;
  const detailHidesCardNumber = selectedCard ? isNumberlessLabel(selectedCard.cardLabel) : false;
  const filteredCards = useMemo(
    () => cards.filter((card) => getCardCategory(card.cardLabel) === selectedTab),
    [cards, selectedTab]
  );
  const tabLabelOptions = useMemo(
    () => REGISTERED_CARD_LABELS.filter((label) => getCardCategory(label) === selectedTab),
    [selectedTab]
  );
  const canSave = hidesCardNumber || cardLastFour.length === 4 || cardLastFour.length === 0;
  const canSaveDetail =
    detailHidesCardNumber || detailCardLastFour.length === 4 || detailCardLastFour.length === 0;

  useEffect(() => {
    if (hidesCardNumber) {
      setCardLastFour('');
    }
  }, [hidesCardNumber]);

  useEffect(() => {
    if (!tabLabelOptions.includes(selectedLabel)) {
      setSelectedLabel(tabLabelOptions[0] ?? '삼성');
    }
  }, [selectedLabel, tabLabelOptions]);

  useEffect(() => {
    setFormError('');
  }, [selectedLabel, cardLastFour]);

  useEffect(() => {
    if (detailHidesCardNumber) {
      setDetailCardLastFour('');
    }
  }, [detailHidesCardNumber]);

  useEffect(() => {
    setDetailError('');
  }, [detailCardLastFour]);

  const handleSave = async () => {
    if (!householdId || !ownerName) {
      return;
    }

    await mutation.run(async () => {
      const documentId = await addRegisteredCard({
        householdId,
        owner: ownerName,
        cardLabel: selectedLabel,
        cardLastFour: hidesCardNumber ? '' : cardLastFour,
      });

      if (!documentId) {
        throw new Error('이미 등록된 카드입니다.');
      }

    }, () => {
      setCardLastFour('');
      setSelectedLabel(tabLabelOptions[0] ?? '삼성');
      setFormError('');
      setIsAdding(false);
    });
  };

  const handleSaveDetail = async () => {
    if (!householdId || !ownerName || !selectedCard || isSavingDetail) {
      return;
    }

    setIsSavingDetail(true);
    try {
      const updated = await updateRegisteredCard({
        cardId: selectedCard.id,
        expectedVersion: editingCardVersion,
        householdId,
        owner: ownerName,
        cardLabel: selectedCard.cardLabel,
        cardLastFour: detailHidesCardNumber ? '' : detailCardLastFour,
      });

      if (!updated) {
        setDetailError('이미 등록된 카드입니다.');
        return;
      }

      setSelectedCardId(null);
      setDetailError('');
    } catch {
      setDetailError('카드 정보를 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setIsSavingDetail(false);
    }
  };

  const handleDelete = async () => {
    if (!pendingDeleteId) {
      return;
    }

    await mutation.run(() => deleteRegisteredCard(pendingDeleteId, pendingDeleteVersion), () => {

    if (selectedCardId === pendingDeleteId) {
      setSelectedCardId(null);
    }

    setPendingDeleteId(null);
    });
  };

  const clearPressTimer = () => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  };

  const cleanupDragListeners = () => {
    dragUnsubscribeRef.current?.();
    dragUnsubscribeRef.current = null;
  };

  const finishDrag = async () => {
    clearPressTimer();
    cleanupDragListeners();

    if (!dragStateRef.current?.active) {
      dragStateRef.current = null;
      return;
    }

    const expectedCollectionVersion = dragStateRef.current.collectionVersion;
    dragStateRef.current = null;
    setDraggingCardId(null);
    lastDragEndRef.current = Date.now();

    if (householdId && ownerName) {
      try { await updateRegisteredCardOrder(cardsRef.current.map((card) => card.id), expectedCollectionVersion); }
      catch (error) { setLoadError(error instanceof Error ? error.message : '카드 순서를 저장하지 못했습니다. 목록을 확인해 주세요.'); }
    }
  };

  const handleCardPointerDown = (cardId: string) => (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }

    const startX = event.clientX;
    const startY = event.clientY;
    dragStateRef.current = { cardId, active: false, collectionVersion: cardsRef.current[0]?.collectionVersion ?? 0 };

    clearPressTimer();
    cleanupDragListeners();

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const dragState = dragStateRef.current;
      if (!dragState) {
        return;
      }

      const movedDistance = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (!dragState.active && movedDistance > 8) {
        clearPressTimer();
      }

      if (!dragState.active) {
        return;
      }

      moveEvent.preventDefault();
      const target = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY) as HTMLElement | null;
      const targetCard = target?.closest('[data-card-id]') as HTMLElement | null;
      const targetId = targetCard?.dataset.cardId;

      if (!targetId || targetId === dragState.cardId) {
        return;
      }

      setCards((prev) => moveCard(prev, dragState.cardId, targetId));
    };

    const handlePointerUp = () => {
      void finishDrag();
    };

    dragUnsubscribeRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    pressTimerRef.current = setTimeout(() => {
      if (!dragStateRef.current || dragStateRef.current.cardId !== cardId) {
        return;
      }

      dragStateRef.current.active = true;
      setDraggingCardId(cardId);
    }, 240);
  };

  useEffect(() => {
    return () => {
      clearPressTimer();
      cleanupDragListeners();
    };
  }, []);

  useEffect(() => {
    if (!draggingCardId) {
      return;
    }

    const preventScroll = (event: TouchEvent) => {
      event.preventDefault();
    };

    const previousBodyOverflow = document.body.style.overflow;
    const previousHtmlOverflow = document.documentElement.style.overflow;

    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    document.addEventListener('touchmove', preventScroll, { passive: false });

    return () => {
      document.body.style.overflow = previousBodyOverflow;
      document.documentElement.style.overflow = previousHtmlOverflow;
      document.removeEventListener('touchmove', preventScroll);
    };
  }, [draggingCardId]);

  return (
    <div>
      <SettingsSectionButton
        icon={CreditCard}
        title="카드 등록"
        summary={ownerName ? `${ownerName}님 카드 ${cards.length}개` : '구성원을 먼저 선택해주세요'}
        expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
      />

      {isOpen && (
        <div className="border-t border-slate-100">
          {!ownerName ? (
            <div className="p-4 text-sm text-slate-500">
              카드를 등록하려면 먼저 사용할 구성원을 선택해주세요.
            </div>
          ) : (
            <>
              <div className="border-b border-slate-200 px-4 py-3">
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-1 rounded-2xl bg-slate-100 p-1">
                  {CARD_TAB_ITEMS.map((tab) => {
                    const isActive = selectedTab === tab.key;

                    return (
                      <button
                        key={tab.key}
                        type="button"
                        aria-pressed={isActive}
                        onClick={() => setSelectedTab(tab.key)}
                        className={`min-h-10 rounded-xl px-0.5 py-2 text-[13px] font-semibold leading-none whitespace-nowrap transition-colors sm:px-3 sm:text-sm ${
                          isActive
                            ? 'bg-white text-[#085942] shadow-sm'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {isAdding ? (
                <div className="bg-slate-50 p-4">
                  <div className="space-y-4">
                    <fieldset>
                      <legend className="mb-3 text-sm font-semibold text-slate-700">
                        {getCardLabelTitle(selectedTab)}
                      </legend>
                      <div data-pwa-draft-value={selectedLabel} className={`grid gap-3 ${selectedTab === 'local' ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'}`}>
                        {tabLabelOptions.map((label) => (
                          <button
                            key={label}
                            type="button"
                            aria-label={label}
                            aria-pressed={selectedLabel === label}
                            onClick={() => setSelectedLabel(label)}
                            className="relative min-h-11 min-w-0 rounded-lg focus-visible:outline-offset-4 aria-pressed:ring-2 aria-pressed:ring-emerald-700 aria-pressed:ring-offset-2"
                          >
                            <PaymentCardFace label={label} lastFour={selectedLabel === label ? cardLastFour : undefined} />
                            {selectedLabel === label && (
                              <span className="absolute -right-1.5 -top-1.5 rounded-full bg-emerald-700 p-0.5 text-white ring-2 ring-white">
                                <Check aria-hidden className="h-3 w-3" strokeWidth={3} />
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    </fieldset>

                    {!hidesCardNumber && (
                      <div>
                        <label className="mb-1 block text-sm text-slate-600">
                          카드번호 끝 4자리 <span className="text-slate-400">(선택)</span>
                        </label>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={4}
                          value={cardLastFour}
                          onChange={(event) =>
                            setCardLastFour(event.target.value.replace(/\D/g, '').slice(0, 4))
                          }
                          placeholder="예: 1234"
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                        />
                        <p className="mt-1 text-xs text-slate-500">{CARD_NUMBER_HINT}</p>
                      </div>
                    )}

                    {(formError || mutation.error) && <p role="alert" className="text-sm text-red-500">{formError || mutation.error}</p>}

                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          if (mutation.pending) return;
                          mutation.clearError();
                          setIsAdding(false);
                          setCardLastFour('');
                          setSelectedLabel(tabLabelOptions[0] ?? '삼성');
                          setFormError('');
                        }}
                        className="flex-1 rounded-lg border border-slate-300 px-4 py-2 text-slate-600 transition-colors hover:bg-slate-100"
                      >
                        취소
                      </button>
                      <button
                        onClick={() => {
                          void handleSave();
                        }}
                        disabled={!canSave || mutation.pending}
                        className="flex-1 rounded-lg bg-emerald-700 px-4 py-2 text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        저장
                      </button>
                    </div>
                  </div>
                </div>
              ) : isLoading ? (
                <div className="p-6 text-center text-sm text-slate-400">불러오는 중입니다.</div>
              ) : loadError && cards.length === 0 ? (
                <div className="p-6 text-center text-sm text-red-500">{loadError}</div>
              ) : filteredCards.length === 0 ? (
                <div className="p-6 text-center text-sm text-slate-400">
                  {cards.length === 0 ? '등록된 카드가 없습니다.' : '이 분류에 등록된 카드가 없습니다.'}
                </div>
              ) : (
                <div className={`grid gap-3 p-4 ${selectedTab === 'simple' ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-3'} ${draggingCardId ? 'touch-none' : ''}`}>
                  {filteredCards.map((card) => (
                    <RegisteredCardTile
                      key={card.id}
                      card={card}
                      isDragging={draggingCardId === card.id}
                      onPointerDown={handleCardPointerDown(card.id)}
                      onClick={() => {
                        if (Date.now() - lastDragEndRef.current < 250) {
                          return;
                        }

                        setSelectedCardId(card.id);
                        setDetailCardLastFour(card.cardLastFour);
                        setEditingCardVersion(card.version);
                        setDetailError('');
                      }}
                    />
                  ))}
                </div>
              )}

              {!isAdding && ownerMemberId && ownerName && !isLoading && !loadError && (
                <button
                  onClick={() => setIsAdding(true)}
                  className="flex w-full items-center justify-center gap-2 border-t border-slate-200 p-4 font-medium text-emerald-700 transition-colors hover:bg-emerald-50"
                >
                  <Plus className="h-5 w-5" />
                  카드 등록
                </button>
              )}
            </>
          )}
        </div>
      )}

      {selectedCard && (
        <ModalOverlay onClose={() => setSelectedCardId(null)}>
          <div
            className="my-auto w-full max-w-md rounded-3xl bg-white shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
              <div>
                <h3 className="text-lg font-semibold text-slate-900">등록 카드 수정</h3>
                <p className="mt-1 text-sm text-slate-500">{formatCardDisplay(selectedCard)}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedCardId(null)}
                className="rounded-full p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                aria-label="닫기"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 px-5 py-5">
              <div className="mx-auto w-48 max-w-full rounded-xl">
                <PaymentCardFace label={selectedCard.cardLabel} lastFour={detailCardLastFour} />
              </div>

              {!detailHidesCardNumber && (
                <div>
                  <label className="mb-1 block text-sm text-slate-600">
                    카드번호 끝 4자리 <span className="text-slate-400">(선택)</span>
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={4}
                    value={detailCardLastFour}
                    onChange={(event) =>
                      setDetailCardLastFour(event.target.value.replace(/\D/g, '').slice(0, 4))
                    }
                    placeholder="예: 1234"
                    className="w-full rounded-2xl border border-slate-300 px-4 py-3 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                  <p className="mt-1 text-xs text-slate-500">{CARD_NUMBER_HINT}</p>
                </div>
              )}

              {detailError && <p className="text-sm text-red-500">{detailError}</p>}

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => { setPendingDeleteId(selectedCard.id); setPendingDeleteVersion(editingCardVersion); }}
                  className="flex-1 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 font-medium text-red-600 transition-colors hover:bg-red-100"
                >
                  삭제
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleSaveDetail();
                  }}
                  disabled={!canSaveDetail || isSavingDetail}
                  className="flex-1 rounded-2xl bg-emerald-700 px-4 py-3 font-medium text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSavingDetail ? '저장 중...' : '저장'}
                </button>
              </div>
            </div>
          </div>
        </ModalOverlay>
      )}

      <ConfirmDialog
        isOpen={!!pendingDeleteCard}
        title="등록 카드 삭제"
        message={pendingDeleteCard ? `${formatCardDisplay(pendingDeleteCard)} 카드를 삭제하시겠습니까?` : ''}
        confirmLabel="삭제"
        cancelLabel="취소"
        variant="danger"
        pending={mutation.pending}
        error={mutation.error}
        onConfirm={() => {
          void handleDelete();
        }}
        onCancel={() => setPendingDeleteId(null)}
      />
    </div>
  );
}

function RegisteredCardTile({
  card,
  isDragging = false,
  onPointerDown,
  onClick,
}: {
  card: CardItem;
  isDragging?: boolean;
  onPointerDown?: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-card-id={card.id}
      aria-label={`${formatCardDisplay(card)} 수정`}
      onPointerDown={onPointerDown}
      onClick={onClick}
      className={`min-w-0 rounded-xl transition-transform focus-visible:outline-offset-2 ${
        isDragging ? 'z-10 scale-[1.03] shadow-lg ring-2 ring-emerald-600' : ''
      }`}
    >
      <PaymentCardFace label={card.cardLabel} lastFour={card.cardLastFour} />
    </button>
  );
}
