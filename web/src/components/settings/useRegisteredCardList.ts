import { useEffect, useRef, useState } from 'react';
import { subscribeToRegisteredCards, updateRegisteredCardOrder } from '@/lib/registeredCardService';
import { useHousehold } from '@/contexts/HouseholdContext';

export interface CardOwner {
  householdId?: string | null;
  ownerMemberId?: string | null;
  ownerName?: string | null;
}

export interface CardItem {
  id: string;
  cardLabel: string;
  cardLastFour: string;
  orderIndex?: number;
  version: number;
  collectionVersion: number;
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

export function useRegisteredCardList({ householdId, ownerMemberId, ownerName }: CardOwner) {
  const { remoteReadEpoch = 0 } = useHousehold();
  const [cards, setCards] = useState<CardItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const cardsRef = useRef<CardItem[]>([]);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragStateRef = useRef<{ cardId: string; active: boolean; collectionVersion: number } | null>(null);
  const dragUnsubscribeRef = useRef<(() => void) | null>(null);
  const lastDragEndRef = useRef(0);

  // 마지막 이동과 놓기가 같은 렌더 전에 일어나도 저장할 순서는 즉시 반영합니다.
  const showCards = (next: CardItem[]) => {
    cardsRef.current = next;
    setCards(next);
  };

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
        showCards(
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
    if (!householdId || !ownerMemberId || !ownerName || cards.length === 0) {
      return;
    }

    if (!cards.some((card) => typeof card.orderIndex !== 'number')) {
      return;
    }

    void updateRegisteredCardOrder(cards.map((card) => card.id), cards[0].collectionVersion).catch(() => setLoadError('카드 순서를 저장하지 못했습니다. 목록을 확인해 주세요.'));
  }, [cards, householdId, ownerMemberId, ownerName]);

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

      showCards(moveCard(cardsRef.current, dragState.cardId, targetId));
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

  const justDragged = () => Date.now() - lastDragEndRef.current < 250;
  return { cards, isLoading, loadError, draggingCardId, handleCardPointerDown, justDragged };
}
