'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Banknote,
  Camera,
  Check,
  ChevronRight,
  CloudUpload,
  CreditCard,
  Plus,
  ReceiptText,
  Search,
  Trash,
  X,
  WalletCards,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { koreanBusinessDate } from '@/lib/business-date';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useDesignTheme } from '@/components/app-shell';
import { optimizeReceiptImage, generatePreviewDataUrl } from '@/lib/client/image-optimizer';
import {
  canRecordVoice,
  createVoiceDraftFormData,
  isCurrentVoiceRequest,
  isVoiceFieldUncertain,
  mergeVoiceNotes,
  normalizeVoiceDraftResponse,
  resolveVoiceDisabledReason,
  safeVoiceErrorMessage,
  voiceDraftOrderReference,
  voiceDraftToForm,
  type AppliedVoiceDraftMeta,
  type VoiceDraftPreview,
} from '@/lib/client/voice-draft-form';
import {
  abortVoiceRequest,
  selectVoiceRecorderMime,
  VoiceRecorderSession,
  voiceRecordingUnavailableReason,
  type VoiceRecorderMode,
} from '@/lib/client/voice-recorder';

export interface VehicleCandidate {
  vehicleId: string;
  plateMasked: string;
  fullPlate: string;
  model: string;
  customerName: string;
  phone: string;
  customerId?: string | null;
  shopId?: string;
  shopName?: string | null;
  lastServiceDate?: string | null;
  recentOrders?: Array<{
    id: string;
    approved_service_date: string;
    service_type: string;
    total_amount: number;
  }>;
  isFallback?: boolean;
}

export interface ManualOrderItem {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

interface ManualOrderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (orderId: string, status: string, isDuplicate?: boolean) => void;
  initialPlate?: string;
  initialShopId?: string;
  canDecide?: boolean;
}

const COMMON_SERVICE_ITEMS = [
  { name: '엔진오일 및 필터 교환', unitPrice: 35000 },
  { name: '앞/뒤 브레이크 패드 교체', unitPrice: 45000 },
  { name: '구동계(벨트/웨이트) 점검 교체', unitPrice: 85000 },
  { name: '점화플러그 교체', unitPrice: 20000 },
  { name: '앞/뒤 타이어 교체', unitPrice: 75000 },
  { name: '배터리 교체 및 충전계통 점검', unitPrice: 55000 },
  { name: '정기 종합 점검 및 공임', unitPrice: 30000 },
];

type VoiceUiState =
  | 'idle'
  | 'requesting_permission'
  | 'recording'
  | 'processing'
  | 'review'
  | 'error';

const VOICE_STATE_LABELS: Record<VoiceUiState, string> = {
  idle: '음성으로 정비내용 입력',
  requesting_permission: '마이크 권한 확인 중',
  recording: '녹음 중 · 손을 떼면 처리',
  processing: '음성을 전사하고 정비 초안을 만드는 중',
  review: '음성 초안을 확인해 주세요',
  error: '음성 입력을 완료하지 못했습니다',
};

export function ManualOrderModal({
  isOpen,
  onClose,
  onSuccess,
  initialPlate = '',
  initialShopId = 'yongjeon',
  canDecide = false,
}: ManualOrderModalProps) {
  const { isIndustrial, isEnterprise } = useDesignTheme();

  // 멱등성 키: 모달이 열릴 때 1회 생성, 재시도 시 유지, 모달 닫힐 때 초기화
  const [idempotencyKey, setIdempotencyKey] = useState<string>('');

  // 스텝 상태: 'lookup' | 'candidates' | 'entry'
  const [step, setStep] = useState<'lookup' | 'candidates' | 'entry'>('lookup');

  // Step 1 상태
  const [plateInput, setPlateInput] = useState(initialPlate);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupConfidence, setLookupConfidence] = useState<number | null>(null);
  const [candidates, setCandidates] = useState<VehicleCandidate[]>([]);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupNotice, setLookupNotice] = useState<{
    title: string;
    message: string;
    isWarning?: boolean;
  } | null>(null);

  // 선택된 차량 / 고객 정보
  const [selectedVehicle, setSelectedVehicle] = useState<VehicleCandidate | null>(null);
  const [isNewVehicle, setIsNewVehicle] = useState(false);

  // 신규 차량/고객 직접 입력 필드
  const [customPlate, setCustomPlate] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [customCustomerName, setCustomCustomerName] = useState('');
  const [customPhone, setCustomPhone] = useState('');

  // Step 2 전표 입력 상태
  const [shopId, setShopId] = useState(initialShopId);
  const [serviceDate, setServiceDate] = useState(
    () => koreanBusinessDate(),
  );
  const [serviceType, setServiceType] = useState<'personal' | 'rental' | 'lease'>('personal');
  const [items, setItems] = useState<ManualOrderItem[]>([
    {
      id: crypto.randomUUID(),
      name: '엔진오일 및 필터 교환',
      quantity: 1,
      unitPrice: 35000,
      amount: 35000,
    },
  ]);
  const [paymentMethod, setPaymentMethod] = useState<'card' | 'cash' | 'transfer'>('card');
  const [paymentAmount, setPaymentAmount] = useState<number>(35000);
  const [paymentNote, setPaymentNote] = useState('');
  const [orderNotes, setOrderNotes] = useState('');
  const [requestImmediateApproval, setRequestImmediateApproval] = useState(false);

  // 제출 상태
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Voice Draft는 오디오나 transcript 없이 검토용 최소 필드와 C8용 metadata만 메모리에 둔다.
  const [voiceUiState, setVoiceUiState] = useState<VoiceUiState>('idle');
  const [voiceMode, setVoiceMode] = useState<VoiceRecorderMode>('hold');
  const [voiceElapsedSeconds, setVoiceElapsedSeconds] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voicePreview, setVoicePreview] = useState<VoiceDraftPreview | null>(null);
  const [voiceApplyConfirm, setVoiceApplyConfirm] = useState(false);
  const [appliedVoiceMeta, setAppliedVoiceMeta] =
    useState<AppliedVoiceDraftMeta | null>(null);
  const [appliedVoiceItemIds, setAppliedVoiceItemIds] = useState<string[]>([]);
  const [voiceZeroPriceConfirmed, setVoiceZeroPriceConfirmed] = useState(false);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plateInputRef = useRef<HTMLInputElement>(null);
  const voiceRecorderRef = useRef<VoiceRecorderSession | null>(null);
  const voiceAbortRef = useRef<AbortController | null>(null);
  const voiceRequestGenerationRef = useRef(0);
  const voiceScopeRef = useRef({ shopId, vehicleId: selectedVehicle?.vehicleId });

  const cancelVoiceActivity = useCallback((nextState: VoiceUiState = 'idle') => {
    voiceRequestGenerationRef.current += 1;
    abortVoiceRequest(voiceAbortRef.current);
    voiceAbortRef.current = null;
    voiceRecorderRef.current?.cancel();
    voiceRecorderRef.current = null;
    setVoiceElapsedSeconds(0);
    setVoiceUiState(nextState);
  }, []);

  const discardVoiceDraft = useCallback(() => {
    cancelVoiceActivity('idle');
    setVoiceError(null);
    setVoicePreview(null);
    setVoiceApplyConfirm(false);
    setAppliedVoiceMeta(null);
    setAppliedVoiceItemIds([]);
    setVoiceZeroPriceConfirmed(false);
  }, [cancelVoiceActivity]);

  useEffect(() => {
    voiceScopeRef.current = { shopId, vehicleId: selectedVehicle?.vehicleId };
  }, [shopId, selectedVehicle?.vehicleId]);

  // 모달 라이프사이클: 열릴 때 키 1회 생성
  useEffect(() => {
    if (isOpen) {
      const newKey = crypto.randomUUID();
      setIdempotencyKey(newKey);
      setStep(initialPlate ? 'entry' : 'lookup');
      setPlateInput(initialPlate);
      setCustomPlate(initialPlate);
      setSelectedVehicle(null);
      setIsNewVehicle(!initialPlate);
      setSubmitError(null);
      setLookupError(null);
      setLookupNotice(null);
      discardVoiceDraft();
    } else {
      setIdempotencyKey('');
      discardVoiceDraft();
      if (imagePreview && imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);
      setImagePreview(null);
      setImageFile(null);
    }
  }, [isOpen, initialPlate, discardVoiceDraft]);

  useEffect(
    () => () => {
      voiceRequestGenerationRef.current += 1;
      abortVoiceRequest(voiceAbortRef.current);
      voiceRecorderRef.current?.dispose();
      voiceAbortRef.current = null;
      voiceRecorderRef.current = null;
    },
    [],
  );

  // 총 금액 자동 계산
  const totalAmount = items.reduce((sum, it) => sum + (Number(it.amount) || 0), 0);

  // 항목 금액 변경 시 결제 금액 동기화
  useEffect(() => {
    setPaymentAmount(totalAmount);
  }, [totalAmount]);

  const uploadVoiceDraft = async (
    audio: Blob,
    durationSeconds: number,
    requestGeneration: number,
    requestShopId: string,
    requestVehicleId: string,
  ) => {
    if (
      !isCurrentVoiceRequest({
        requestGeneration,
        currentGeneration: voiceRequestGenerationRef.current,
        requestShopId,
        currentShopId: voiceScopeRef.current.shopId,
        requestVehicleId,
        currentVehicleId: voiceScopeRef.current.vehicleId,
      })
    ) {
      return;
    }

    setVoiceUiState('processing');
    setVoiceError(null);
    const controller = new AbortController();
    voiceAbortRef.current = controller;
    let safeFailureMessage =
      '음성 초안을 만들지 못했습니다. 기존 수기 입력을 이용해 주세요.';

    try {
      const formData = createVoiceDraftFormData({
        shopId: requestShopId,
        vehicleId: requestVehicleId,
        audio,
        durationSeconds,
      });
      const response = await fetch('/api/voice/work-order-draft', {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });
      const responseBody: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        safeFailureMessage = safeVoiceErrorMessage(responseBody);
        throw new Error('voice request failed');
      }

      let preview: VoiceDraftPreview;
      try {
        preview = normalizeVoiceDraftResponse(responseBody);
      } catch {
        throw new Error('voice response invalid');
      }
      if (
        !isCurrentVoiceRequest({
          requestGeneration,
          currentGeneration: voiceRequestGenerationRef.current,
          requestShopId,
          currentShopId: voiceScopeRef.current.shopId,
          requestVehicleId,
          currentVehicleId: voiceScopeRef.current.vehicleId,
        }) ||
        preview.meta.shopId !== requestShopId ||
        preview.meta.vehicleId !== requestVehicleId
      ) {
        return;
      }

      setVoicePreview(preview);
      setVoiceUiState('review');
    } catch {
      if (controller.signal.aborted) return;
      setVoiceError(safeFailureMessage);
      setVoiceUiState('error');
    } finally {
      if (voiceAbortRef.current === controller) voiceAbortRef.current = null;
    }
  };

  const startVoiceRecording = async () => {
    const requestVehicleId = selectedVehicle?.vehicleId;
    if (
      !canRecordVoice({
        vehicleId: requestVehicleId,
        vehicleShopId: selectedVehicle?.shopId,
        shopId,
        isNewVehicle,
        isBusy:
          voiceUiState === 'requesting_permission' ||
          voiceUiState === 'recording' ||
          voiceUiState === 'processing',
      }) ||
      !requestVehicleId
    ) {
      setVoiceError(
        voiceDisabledReason ??
          '번호판 조회 후 차량을 직접 선택해야 음성 입력을 사용할 수 있습니다.',
      );
      return;
    }

    const getUserMedia: unknown = navigator.mediaDevices
      ? Reflect.get(navigator.mediaDevices, 'getUserMedia')
      : undefined;
    const unavailableReason = voiceRecordingUnavailableReason({
      isSecureContext: window.isSecureContext,
      hasGetUserMedia: typeof getUserMedia === 'function',
      hasMediaRecorder: typeof MediaRecorder !== 'undefined',
    });
    if (unavailableReason) {
      setVoiceError(unavailableReason);
      setVoiceUiState('error');
      return;
    }

    cancelVoiceActivity('requesting_permission');
    setVoiceError(null);
    setVoicePreview(null);
    setVoiceApplyConfirm(false);
    setAppliedVoiceMeta(null);
    setAppliedVoiceItemIds([]);
    setVoiceZeroPriceConfirmed(false);
    const requestGeneration = voiceRequestGenerationRef.current;
    const requestShopId = shopId;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        requestGeneration !== voiceRequestGenerationRef.current ||
        voiceScopeRef.current.shopId !== requestShopId ||
        voiceScopeRef.current.vehicleId !== requestVehicleId
      ) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }

      const supportCheck: unknown = Reflect.get(MediaRecorder, 'isTypeSupported');
      const mimeType = selectVoiceRecorderMime(
        typeof supportCheck === 'function'
          ? (candidate) =>
              Boolean(Reflect.apply(supportCheck, MediaRecorder, [candidate]))
          : undefined,
      );
      let recorder: MediaRecorder;
      try {
        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
      } catch {
        for (const track of stream.getTracks()) track.stop();
        throw new Error(
          '이 브라우저에서는 음성 녹음을 사용할 수 없습니다. 기존 수기 입력을 이용해 주세요.',
        );
      }

      const session = new VoiceRecorderSession({
        recorder,
        stream,
        mimeType,
        onElapsed: setVoiceElapsedSeconds,
        onComplete: (blob, recordedDurationSeconds) => {
          voiceRecorderRef.current = null;
          void uploadVoiceDraft(
            blob,
            recordedDurationSeconds,
            requestGeneration,
            requestShopId,
            requestVehicleId,
          );
        },
        onError: (message) => {
          if (requestGeneration !== voiceRequestGenerationRef.current) return;
          voiceRecorderRef.current = null;
          setVoiceError(message);
          setVoiceUiState('error');
        },
      });
      voiceRecorderRef.current = session;
      if (session.start()) {
        setVoiceElapsedSeconds(0);
        setVoiceUiState('recording');
      }
    } catch (error) {
      if (requestGeneration !== voiceRequestGenerationRef.current) return;
      setVoiceError(
        error instanceof Error && error.name === 'NotAllowedError'
          ? '마이크 권한이 거부되었습니다. 기존 수기 입력을 이용해 주세요.'
          : error instanceof Error
            ? error.message
            : '이 브라우저에서는 음성 녹음을 사용할 수 없습니다. 기존 수기 입력을 이용해 주세요.',
      );
      setVoiceUiState('error');
    }
  };

  const applyVoiceDraft = () => {
    if (!voicePreview) return;
    if (items.length > 0 || orderNotes.trim()) {
      setVoiceApplyConfirm(true);
      return;
    }
    commitVoiceDraftToForm();
  };

  const commitVoiceDraftToForm = () => {
    if (!voicePreview) return;
    const mapped = voiceDraftToForm(voicePreview);
    setItems(mapped.items);
    setOrderNotes((current) => mergeVoiceNotes(current, mapped.notes));
    setAppliedVoiceMeta(voicePreview.meta);
    setAppliedVoiceItemIds(mapped.items.map((item) => item.id));
    setVoiceZeroPriceConfirmed(false);
    setVoiceApplyConfirm(false);
    setVoicePreview(null);
    setVoiceUiState('idle');
  };

  const handleVoiceModeChange = (mode: VoiceRecorderMode) => {
    if (mode === voiceMode) return;
    cancelVoiceActivity('idle');
    setVoiceMode(mode);
    setVoiceError(null);
  };

  const handleClose = () => {
    discardVoiceDraft();
    onClose();
  };

  const handleReturnToLookup = () => {
    discardVoiceDraft();
    setStep('lookup');
  };

  // 번호판 이미지 업로드 및 AI 판독
  const handleImageSelected = async (file: File) => {
    setImageFile(file);
    if (imagePreview && imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);

    // 모바일 웹뷰 호환성을 위한 Base64 Data URL 생성
    const previewUrl = await generatePreviewDataUrl(file);
    setImagePreview(previewUrl);
    setLookupLoading(true);
    setLookupError(null);
    setLookupNotice(null);

    try {
      const optimized = await optimizeReceiptImage(file);
      const formData = new FormData();
      formData.append('image', optimized);

      const res = await fetch('/api/vehicles/lookup-plate', {
        method: 'POST',
        body: formData,
      });

      const data = (await res.json()) as any;
      if (!res.ok) {
        throw new Error(data.error || '번호판 인식 및 조회에 실패했습니다.');
      }

      handleLookupSuccess(data);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : '조회 중 오류가 발생했습니다.');
    } finally {
      setLookupLoading(false);
    }
  };

  // 텍스트 번호판 조회
  const handleTextLookup = async () => {
    const query = plateInput.trim();
    if (!query) return;

    setLookupLoading(true);
    setLookupError(null);
    setLookupNotice(null);

    try {
      const res = await fetch('/api/vehicles/lookup-plate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plateText: query }),
      });

      const data = (await res.json()) as any;
      if (!res.ok) {
        throw new Error(data.error || '번호판 조회에 실패했습니다.');
      }

      handleLookupSuccess(data);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : '조회 중 오류가 발생했습니다.');
    } finally {
      setLookupLoading(false);
    }
  };

  // 조회 결과 분기 처리: OCR exact 여부와 관계없이 사용자가 후보를 직접 확정한다.
  const handleLookupSuccess = (data: {
    plateText?: string;
    extractedPlate?: string;
    plateDigits?: string;
    confidence?: number;
    exact?: VehicleCandidate | null;
    candidates?: VehicleCandidate[];
    candidate?: VehicleCandidate | null;
    status?: string;
    isLocationBlocked?: boolean;
    ocrFailed?: boolean;
    notice?: string;
  }) => {
    // 0. Cloudflare 엣지 리전 제한 또는 AI 자동 판독 실패 분기
    if (data.isLocationBlocked) {
      setLookupNotice({
        title: '클라우드 엣지 AI 판독 제한',
        message: '클라우드 엣지(Cloudflare) 리전 제한으로 AI 자동 인식이 지원되지 않습니다. 아래 번호판 4자리를 직접 입력 후 [조회]를 눌러주세요.',
        isWarning: true,
      });
      setStep('lookup');
      setTimeout(() => {
        plateInputRef.current?.focus();
      }, 100);
      return;
    }

    if (data.ocrFailed || (!data.plateText && !data.extractedPlate && !data.plateDigits)) {
      setLookupNotice({
        title: '번호판 자동 판독 실패',
        message: data.notice || '사진에서 번호판 숫자를 인식하지 못했습니다. 번호판 4자리를 직접 입력해 주세요.',
        isWarning: true,
      });
      setStep('lookup');
      setTimeout(() => {
        plateInputRef.current?.focus();
      }, 100);
      return;
    }

    const detectedPlate = data.plateText || data.extractedPlate || plateInput.trim();
    setPlateInput(detectedPlate);
    setCustomPlate(detectedPlate);
    setLookupConfidence(data.confidence ?? null);
    setLookupNotice(null);

    const exactMatch = data.exact || (data.status === 'single_match' ? data.candidate : null);
    const candidateList = data.candidates || (data.candidate ? [data.candidate] : []);

    if (exactMatch || candidateList.length > 0) {
      // exact/single match도 자동 선택하지 않고 후보 카드에서 직접 확인한다.
      const explicitCandidates = exactMatch
        ? [exactMatch, ...candidateList.filter((item) => item.vehicleId !== exactMatch.vehicleId)]
        : candidateList;
      setSelectedVehicle(null);
      setIsNewVehicle(false);
      setCandidates(explicitCandidates);
      setStep('candidates');
    } else {
      // 일치 차량 없음: 신규 등록 분기로 안내
      setSelectedVehicle(null);
      setIsNewVehicle(true);
      setStep('entry');
    }
  };

  // 후보 차량 선택
  const handleSelectCandidate = (cand: VehicleCandidate) => {
    discardVoiceDraft();
    setSelectedVehicle(cand);
    setIsNewVehicle(false);
    setCustomPlate(cand.fullPlate);
    // 차량은 소속 지점 범위에서만 조회·저장된다. 지점을 맞추지 않으면 Voice가 잠기고
    // 저장도 서버에서 404(지정된 차량을 찾을 수 없습니다)로 실패한다.
    if (cand.shopId) setShopId(cand.shopId);
    setStep('entry');
  };

  // 신규 차량으로 등록 선택
  const handleRegisterAsNew = () => {
    discardVoiceDraft();
    setSelectedVehicle(null);
    setIsNewVehicle(true);
    setStep('entry');
  };

  // 정비 항목 추가
  const addItem = (preset?: { name: string; unitPrice: number }) => {
    const newItem: ManualOrderItem = {
      id: crypto.randomUUID(),
      name: preset?.name || '신규 정비 항목',
      quantity: 1,
      unitPrice: preset?.unitPrice || 0,
      amount: preset?.unitPrice || 0,
    };
    setItems((prev) => [...prev, newItem]);
  };

  // 정비 항목 수정
  const updateItem = (
    id: string,
    field: keyof ManualOrderItem,
    val: string | number,
  ) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== id) return it;
        const updated = { ...it, [field]: val };
        if (field === 'quantity' || field === 'unitPrice') {
          updated.amount = Number(updated.quantity || 0) * Number(updated.unitPrice || 0);
        }
        return updated;
      }),
    );
  };

  // 정비 항목 삭제
  const removeItem = (id: string) => {
    if (items.length <= 1) return;
    setItems((prev) => prev.filter((it) => it.id !== id));
  };

  // 전표 최종 제출
  const handleSubmitOrder = async () => {
    setSubmitting(true);
    setSubmitError(null);

    try {
      // PII 마스킹 검증: 신규 입력 시 '*' 차단
      if (isNewVehicle) {
        if (customCustomerName.includes('*')) {
          throw new Error('고객명에 마스킹 문자(*)가 포함되어 있습니다. 실명을 입력하세요.');
        }
        if (customPhone.includes('*')) {
          throw new Error('연락처에 마스킹 문자(*)가 포함되어 있습니다. 원본 번호를 입력하세요.');
        }
        if (customPlate.includes('*')) {
          throw new Error('차량 번호판에 마스킹 문자(*)가 포함되어 있습니다. 정확한 번호판을 입력하세요.');
        }
        if (!customPlate.trim()) {
          throw new Error('차량 번호판을 입력해주세요.');
        }
      }

      if (items.length === 0) {
        throw new Error('최소 1개 이상의 정비 항목이 필요합니다.');
      }
      for (const item of items) {
        if (!item.name.trim()) throw new Error('정비 항목명을 입력해주세요.');
        if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
          throw new Error('정비 항목 수량은 0보다 커야 합니다.');
        }
        if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
          throw new Error('정비 항목 단가는 0 이상이어야 합니다.');
        }
        if (item.amount !== item.quantity * item.unitPrice) {
          throw new Error('정비 항목 금액을 다시 확인해주세요.');
        }
      }

      const appliedVoiceItems = items.filter((item) =>
        appliedVoiceItemIds.includes(item.id),
      );
      if (
        appliedVoiceItems.length > 0 &&
        appliedVoiceItems.every((item) => item.unitPrice === 0) &&
        !voiceZeroPriceConfirmed
      ) {
        throw new Error('음성으로 추가된 항목의 0원 가격을 확인해주세요.');
      }

      const payload = {
        idempotencyKey, // 멱등성 방어 키 (재시도 시에도 동일)
        shopId,
        serviceDate,
        serviceType,
        vehicleId: selectedVehicle?.vehicleId,
        customerId: selectedVehicle?.customerId,
        plateText: isNewVehicle ? customPlate.trim() : undefined,
        vehicleModel: isNewVehicle ? customModel.trim() || '차종 미지정' : undefined,
        customerName: isNewVehicle ? customCustomerName.trim() || '현장 수기접수' : undefined,
        phone: isNewVehicle ? customPhone.trim() : undefined,
        items: items.map((it) => ({
          name: it.name.trim(),
          quantity: Number(it.quantity) || 1,
          unitPrice: Number(it.unitPrice) || 0,
          amount: Number(it.amount) || 0,
        })),
        paymentMethod,
        paymentAmount: Number(paymentAmount) || totalAmount,
        paymentNote: paymentNote.trim() || undefined,
        notes: orderNotes.trim() || undefined,
        requestImmediateApproval: Boolean(canDecide && requestImmediateApproval),
        ...voiceDraftOrderReference(appliedVoiceMeta),
      };

      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await res.json()) as unknown;

      if (!res.ok) {
        throw new Error(safeVoiceErrorMessage(data, '전표 등록에 실패했습니다.'));
      }

      const orderId =
        data && typeof data === 'object' ? Reflect.get(data, 'orderId') : undefined;
      const orderStatus =
        data && typeof data === 'object' ? Reflect.get(data, 'status') : undefined;
      const duplicate =
        data && typeof data === 'object' ? Reflect.get(data, 'duplicate') : undefined;
      if (typeof orderId !== 'string' || typeof orderStatus !== 'string') {
        throw new Error('전표 등록 응답이 올바르지 않습니다.');
      }

      // 성공 콜백 호출
      onSuccess(orderId, orderStatus, Boolean(duplicate));
      handleClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '저장 중 오류가 발생했습니다.');
    } finally {
      setSubmitting(false);
    }
  };

  const voiceBusy =
    voiceUiState === 'requesting_permission' ||
    voiceUiState === 'recording' ||
    voiceUiState === 'processing';
  const voiceCanRecord = canRecordVoice({
    vehicleId: selectedVehicle?.vehicleId,
    vehicleShopId: selectedVehicle?.shopId,
    shopId,
    isNewVehicle,
    isBusy: voiceBusy,
  });
  // 원인을 밝히지 않으면 사용자는 지점 불일치를 차량 미선택으로 오해해 조회를 반복한다.
  const voiceDisabledReason = resolveVoiceDisabledReason({
    vehicleId: selectedVehicle?.vehicleId,
    vehicleShopId: selectedVehicle?.shopId,
    vehicleShopName: selectedVehicle?.shopName,
    shopId,
    isNewVehicle,
    isBusy: voiceBusy,
  });
  const appliedVoiceItems = items.filter((item) =>
    appliedVoiceItemIds.includes(item.id),
  );
  const allAppliedVoicePricesAreZero =
    appliedVoiceItems.length > 0 &&
    appliedVoiceItems.every((item) => item.unitPrice === 0);

  const handlePttPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (voiceMode !== 'hold' || event.button !== 0 || voiceBusy) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    void startVoiceRecording();
  };

  const handlePttPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (voiceMode !== 'hold' || event.button !== 0) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!voiceRecorderRef.current?.stop()) cancelVoiceActivity('idle');
  };

  const handlePttPointerCancel = () => {
    if (voiceMode === 'hold') cancelVoiceActivity('idle');
  };

  const handleTapRecording = () => {
    if (
      voiceMode !== 'tap' ||
      voiceUiState === 'requesting_permission' ||
      voiceUiState === 'processing'
    ) {
      return;
    }
    if (voiceUiState === 'recording') {
      voiceRecorderRef.current?.stop();
    } else {
      void startVoiceRecording();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-sm overflow-y-auto">
      <div
        className={`relative w-full max-w-2xl rounded-2xl border shadow-2xl transition-all overflow-hidden my-auto max-h-[92vh] flex flex-col ${
          isEnterprise
            ? 'border-slate-200 bg-white text-slate-900'
            : isIndustrial
              ? 'border-amber-500/40 bg-[#161d28] text-slate-100 shadow-amber-500/10'
              : 'border-slate-800 bg-[#0d131f] text-slate-100'
        }`}
      >
        {/* 모달 상단 헤더 */}
        <div
          className={`flex items-center justify-between border-b p-5 ${
            isEnterprise
              ? 'border-slate-100 bg-slate-50/80'
              : isIndustrial
                ? 'border-slate-800 bg-[#111722]'
                : 'border-slate-800 bg-slate-950/60'
          }`}
        >
          <div className="flex items-center gap-3">
            <div
              className={`grid h-10 w-10 place-items-center rounded-xl font-black ${
                isEnterprise
                  ? 'bg-blue-100 text-blue-700'
                  : isIndustrial
                    ? 'bg-amber-500 text-slate-950 shadow-md'
                    : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
              }`}
            >
              <ReceiptText size={20} strokeWidth={2.4} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-black tracking-tight">현장 수기 정비 접수</h2>
                <span
                  className={`px-2 py-0.5 rounded text-[11px] font-mono font-bold ${
                    isEnterprise
                      ? 'bg-blue-100 text-blue-800'
                      : isIndustrial
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : 'bg-emerald-500/20 text-emerald-300'
                  }`}
                >
                  {step === 'lookup'
                    ? '1단계: 번호판 인식'
                    : step === 'candidates'
                      ? '1-B단계: 후보 차량 선택'
                      : '2단계: 수리내역 및 결제'}
                </span>
              </div>
              <p
                className={`text-xs mt-0.5 ${
                  isEnterprise ? 'text-slate-500' : 'text-slate-400'
                }`}
              >
                번호판 촬영 기반 즉석 전표 발행 · 중복 결제 방어(Idempotent)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="닫기"
            className={`rounded-lg p-2 transition ${
              isEnterprise
                ? 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            <X size={20} />
          </button>
        </div>

        {/* 모달 본문 */}
        <div className="p-5 sm:p-6 space-y-6 overflow-y-auto flex-1">
          {/* STEP 1: 번호판 인식 및 검색 */}
          {step === 'lookup' && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImageSelected(f);
                    e.target.value = '';
                  }}
                />
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImageSelected(f);
                    e.target.value = '';
                  }}
                />

                <Button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  disabled={lookupLoading}
                  className={`h-12 rounded-xl font-bold flex items-center justify-center gap-2 transition ${
                    isEnterprise
                      ? 'bg-blue-600 hover:bg-blue-500 text-white'
                      : isIndustrial
                        ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 font-black'
                        : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold'
                  }`}
                >
                  <Camera size={18} />
                  <span>카메라로 번호판 촬영</span>
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={lookupLoading}
                  className={`h-12 rounded-xl font-bold flex items-center justify-center gap-2 transition ${
                    isEnterprise || isIndustrial
                      ? 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                      : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  <CloudUpload size={18} />
                  <span>사진 파일 선택</span>
                </Button>
              </div>

              {imagePreview && (
                <div className="relative rounded-xl border border-slate-700/60 overflow-hidden bg-black/40 p-2 flex items-center gap-4">
                  <img
                    src={imagePreview}
                    alt="촬영된 번호판"
                    className="h-20 w-28 object-cover rounded-lg border border-slate-700 shrink-0 bg-slate-900"
                    onError={(e) => {
                      (e.currentTarget as HTMLElement).style.opacity = '0.5';
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-slate-400">촬영된 이미지</p>
                    <p className="text-sm font-bold text-slate-200 truncate">
                      {imageFile?.name || 'capture.jpg'}
                    </p>
                    <p className="text-xs text-slate-500 font-mono">
                      {imageFile ? `${Math.round(imageFile.size / 1024)} KB` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setImageFile(null);
                      if (imagePreview && imagePreview.startsWith('blob:')) URL.revokeObjectURL(imagePreview);
                      setImagePreview(null);
                    }}
                    className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white mr-2"
                  >
                    <X size={16} />
                  </button>
                </div>
              )}

              {lookupNotice && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-amber-300 text-xs flex items-start gap-2.5 shadow-sm">
                  <AlertCircle size={18} className="shrink-0 text-amber-400 mt-0.5" />
                  <div className="flex-1">
                    <p className="font-bold text-amber-200">{lookupNotice.title}</p>
                    <p className="text-amber-300/90 mt-0.5 leading-relaxed">{lookupNotice.message}</p>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  직접 번호판 입력 또는 번호판 뒷자리 (4자리)
                </label>
                <div className="flex gap-2">
                  <Input
                    ref={plateInputRef}
                    value={plateInput}
                    onChange={(e) => setPlateInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleTextLookup();
                    }}
                    placeholder="예: 서울 강남 가 1234 또는 1234"
                    className={`h-12 font-mono text-base sm:text-lg font-black tracking-wider ${
                      isEnterprise
                        ? 'border-slate-300 bg-white text-slate-900'
                        : isIndustrial
                          ? 'border-slate-700 bg-[#0e141e] text-white'
                          : 'border-slate-700 bg-slate-900 text-white'
                    }`}
                  />
                  <Button
                    type="button"
                    onClick={() => void handleTextLookup()}
                    disabled={lookupLoading || !plateInput.trim()}
                    className={`h-12 px-5 font-bold shrink-0 ${
                      isIndustrial
                        ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 font-black'
                        : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold'
                    }`}
                  >
                    <Search size={16} className="mr-1" />
                    <span>조회</span>
                  </Button>
                </div>
              </div>

              {lookupLoading && (
                <div className="grid place-items-center py-6">
                  <Spinner className={`h-8 w-8 ${isIndustrial ? 'text-amber-400' : 'text-emerald-400'}`} />
                  <p className="mt-2 text-xs font-bold text-slate-400 animate-pulse">
                    번호판 판독 및 지점 데이터베이스 질의 중...
                  </p>
                </div>
              )}

              {lookupError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-rose-300 text-xs flex items-center gap-2">
                  <AlertTriangle size={16} className="shrink-0 text-rose-400" />
                  <span>{lookupError}</span>
                </div>
              )}

              <div className="pt-2 border-t border-slate-800">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => handleRegisterAsNew()}
                  className="w-full text-xs text-slate-400 hover:text-slate-200"
                >
                  번호판 조회 없이 바로 수기 전표 작성하기 →
                </Button>
              </div>
            </div>
          )}

          {/* STEP 1-B: 후보 차량 선택 (작업 3: 4자리 일치 후보 카드 목록) */}
          {step === 'candidates' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-black text-slate-200">
                    일치하는 후보 차량 ({candidates.length}건)
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    번호판 숫자 4자리가 일치하는 등록 차량입니다. 차주와 차종을 확인 후 선택하세요.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleReturnToLookup}
                  className="text-xs text-slate-400 hover:text-white"
                >
                  다시 검색
                </Button>
              </div>

              <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
                {candidates.map((cand) => (
                  <div
                    key={cand.vehicleId}
                    className={`rounded-xl border p-4 transition flex items-center justify-between gap-3 ${
                      isEnterprise
                        ? 'border-slate-200 bg-slate-50 hover:bg-slate-100'
                        : isIndustrial
                          ? 'border-slate-800 bg-slate-900/60 hover:border-amber-500/40'
                          : 'border-slate-800 bg-slate-950/60 hover:border-emerald-500/40'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <strong className="text-sm font-extrabold text-slate-100">
                          {cand.customerName}
                        </strong>
                        <span className="text-xs font-mono text-slate-400">{cand.phone}</span>
                        {cand.isFallback && (
                          <span className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-amber-500/20 text-amber-300 border border-amber-500/30">
                            3자리 일치
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-300">
                        {cand.model} · <span className="font-mono font-bold text-emerald-400">{cand.fullPlate}</span>
                      </p>
                      <p className="text-[11px] text-slate-500">
                        소속: {cand.shopName || '지점'} · 최근 정비: {cand.lastServiceDate || '기록 없음'}
                      </p>
                    </div>

                    <Button
                      type="button"
                      onClick={() => handleSelectCandidate(cand)}
                      className={`h-9 px-3.5 rounded-lg text-xs font-black shrink-0 ${
                        isIndustrial
                          ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 font-black'
                          : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold'
                      }`}
                    >
                      <Check size={14} className="mr-1" />
                      이 차량 선택
                    </Button>
                  </div>
                ))}
              </div>

              {/* 작업 3 요구사항: '새 차량으로 등록' 버튼은 목록 맨 아래에 두고 기본 선택으로 만들지 않음 */}
              <div className="pt-3 border-t border-slate-800/80">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleRegisterAsNew}
                  className={`w-full h-11 rounded-xl text-xs font-bold border-dashed transition ${
                    isEnterprise
                      ? 'border-slate-300 hover:bg-slate-50 text-slate-700'
                      : 'border-slate-700 hover:bg-slate-800 text-slate-300'
                  }`}
                >
                  <Plus size={14} className="mr-1.5" />
                  <span>목록에 없음 — 신규 차량으로 새로 등록하기</span>
                </Button>
              </div>
            </div>
          )}

          {/* STEP 2: 수리내역(정비 항목) 및 결제 정보 입력 */}
          {step === 'entry' && (
            <div className="space-y-6">
              {/* 고객 & 차량 요약 카드 */}
              <div
                className={`rounded-xl border p-4 ${
                  isEnterprise
                    ? 'border-slate-200 bg-slate-50'
                    : isIndustrial
                      ? 'border-slate-800 bg-[#0e1420]'
                      : 'border-slate-800 bg-slate-950/80'
                }`}
              >
                <div className="flex items-center justify-between mb-3">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
                    {selectedVehicle ? '기존 등록 고객 차량' : '신규 접수 차량'}
                  </span>
                  <button
                    type="button"
                    onClick={handleReturnToLookup}
                    className="text-xs text-slate-400 hover:text-white underline"
                  >
                    차량 다시 찾기
                  </button>
                </div>

                {selectedVehicle ? (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div>
                      <span className="text-slate-500 block">차주</span>
                      <strong className="text-slate-200 font-bold text-sm">
                        {selectedVehicle.customerName}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500 block">연락처</span>
                      <span className="text-slate-300 font-mono">{selectedVehicle.phone}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">차종</span>
                      <span className="text-slate-300 font-bold">{selectedVehicle.model}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">번호판</span>
                      <span className="text-emerald-400 font-mono font-black text-sm">
                        {selectedVehicle.fullPlate}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-slate-400 block mb-1">
                        차량 번호판 <span className="text-rose-400">*</span>
                      </label>
                      <Input
                        value={customPlate}
                        onChange={(e) => setCustomPlate(e.target.value)}
                        placeholder="예: 서울 강남 가 1234"
                        className="h-10 text-xs font-mono font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-slate-400 block mb-1">차종 모델</label>
                      <Input
                        value={customModel}
                        onChange={(e) => setCustomModel(e.target.value)}
                        placeholder="예: 혼다 PCX 125"
                        className="h-10 text-xs font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-slate-400 block mb-1">차주 성명</label>
                      <Input
                        value={customCustomerName}
                        onChange={(e) => setCustomCustomerName(e.target.value)}
                        placeholder="예: 홍길동 (마스킹 * 금지)"
                        className="h-10 text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-slate-400 block mb-1">연락처</label>
                      <Input
                        value={customPhone}
                        onChange={(e) => setCustomPhone(e.target.value)}
                        placeholder="예: 010-1234-5678 (마스킹 * 금지)"
                        className="h-10 text-xs font-mono"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* 기존 차량을 직접 선택한 경우에만 사용할 수 있는 Voice Draft */}
              <section
                className={`rounded-xl border p-4 space-y-4 ${
                  isEnterprise
                    ? 'border-blue-200 bg-blue-50/70'
                    : 'border-cyan-500/30 bg-cyan-500/5'
                }`}
                aria-label="음성 정비 초안"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-black text-slate-200">
                      Voice Draft
                    </h3>
                    <p className="mt-1 text-[11px] text-slate-400">
                      차량을 확인한 뒤 정비내용만 말해 주세요. 가격은 자동 입력되지 않습니다.
                    </p>
                  </div>
                  <div className="flex rounded-lg border border-slate-700 p-1 text-[11px]">
                    <button
                      type="button"
                      onClick={() => handleVoiceModeChange('hold')}
                      aria-pressed={voiceMode === 'hold'}
                      disabled={voiceBusy}
                      className={`rounded px-2.5 py-1.5 font-bold ${
                        voiceMode === 'hold'
                          ? 'bg-cyan-500 text-slate-950'
                          : 'text-slate-400'
                      }`}
                    >
                      누르고 말하기
                    </button>
                    <button
                      type="button"
                      onClick={() => handleVoiceModeChange('tap')}
                      aria-pressed={voiceMode === 'tap'}
                      disabled={voiceBusy}
                      className={`rounded px-2.5 py-1.5 font-bold ${
                        voiceMode === 'tap'
                          ? 'bg-cyan-500 text-slate-950'
                          : 'text-slate-400'
                      }`}
                    >
                      탭 시작/종료
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onPointerDown={handlePttPointerDown}
                  onPointerUp={handlePttPointerUp}
                  onPointerCancel={handlePttPointerCancel}
                  onClick={handleTapRecording}
                  disabled={
                    voiceUiState === 'processing' ||
                    ((voiceUiState === 'idle' ||
                      voiceUiState === 'review' ||
                      voiceUiState === 'error') &&
                      !voiceCanRecord)
                  }
                  aria-pressed={voiceUiState === 'recording'}
                  aria-label={
                    voiceMode === 'hold'
                      ? '누르고 있는 동안 음성 녹음'
                      : voiceUiState === 'recording'
                        ? '음성 녹음 종료'
                        : '음성 녹음 시작'
                  }
                  className={`min-h-16 w-full touch-none rounded-xl border px-4 text-sm font-black transition ${
                    voiceUiState === 'recording'
                      ? 'border-rose-400 bg-rose-500 text-white'
                      : 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-50'
                  }`}
                >
                  <span aria-hidden="true" className="mr-2">
                    {voiceUiState === 'recording' ? '●' : '🎙'}
                  </span>
                  {VOICE_STATE_LABELS[voiceUiState]}
                  {voiceUiState === 'recording' && (
                    <span className="ml-2 font-mono tabular-nums">
                      {String(Math.floor(voiceElapsedSeconds / 60)).padStart(2, '0')}:
                      {String(voiceElapsedSeconds % 60).padStart(2, '0')} / 01:00
                    </span>
                  )}
                </button>

                <div aria-live="polite" className="text-[11px] text-slate-400">
                  {voiceUiState === 'requesting_permission' ||
                  voiceUiState === 'processing' ? (
                    <span className="inline-flex items-center gap-2">
                      <Spinner className="h-3.5 w-3.5" />
                      {VOICE_STATE_LABELS[voiceUiState]}
                    </span>
                  ) : voiceDisabledReason && voiceUiState !== 'recording' ? (
                    <span>{voiceDisabledReason}</span>
                  ) : voiceMode === 'hold' ? (
                    <span>버튼을 누른 채 말하고 손을 떼면 처리합니다.</span>
                  ) : (
                    <span>한 번 눌러 녹음을 시작하고 다시 눌러 종료합니다.</span>
                  )}
                </div>

                {(voiceUiState === 'recording' ||
                  voiceUiState === 'requesting_permission' ||
                  voiceUiState === 'processing') && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => cancelVoiceActivity('idle')}
                    className="h-9 w-full border-rose-500/40 text-xs font-bold text-rose-300"
                  >
                    음성 입력 취소
                  </Button>
                )}

                {voiceError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300"
                  >
                    {voiceError}
                    <p className="mt-1 text-[11px] text-slate-400">
                      기존 번호판 조회와 수기 입력은 계속 사용할 수 있습니다.
                    </p>
                  </div>
                )}

                {voicePreview && (
                  <div className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/40 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <strong className="text-sm text-cyan-200">음성 초안 미리보기</strong>
                      <span className="text-[10px] font-mono text-slate-500">
                        v{voicePreview.meta.draftVersion} · {voicePreview.meta.schemaVersion}
                      </span>
                    </div>

                    {voicePreview.draft.complaint && (
                      <div className="text-xs">
                        <span className="font-bold text-slate-400">고객 불편사항</span>
                        <p className="mt-1 text-slate-200">{voicePreview.draft.complaint}</p>
                      </div>
                    )}
                    {voicePreview.draft.mileageKmSpoken !== null && (
                      <p className="text-xs text-slate-300">
                        <span className="font-bold text-slate-400">음성 주행거리:</span>{' '}
                        {voicePreview.draft.mileageKmSpoken.toLocaleString()} km
                      </p>
                    )}

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <span className="text-xs font-bold text-slate-400">작업 항목</span>
                        <ul className="mt-1 space-y-1 text-xs text-slate-200">
                          {voicePreview.draft.workItems.map((item, index) => {
                            const needsReview = isVoiceFieldUncertain(
                              `workItems.${index}`,
                              item.confidence,
                              voicePreview.draft.uncertainFields,
                            );
                            return (
                              <li key={`work-${index}`}>
                                {item.nameSpoken} × {item.quantity} ·{' '}
                                {Math.round(item.confidence * 100)}%
                                {needsReview && (
                                  <span className="ml-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300">
                                    확인 필요
                                  </span>
                                )}
                              </li>
                            );
                          })}
                          {voicePreview.draft.workItems.length === 0 && (
                            <li className="text-slate-500">없음</li>
                          )}
                        </ul>
                      </div>
                      <div>
                        <span className="text-xs font-bold text-slate-400">부품</span>
                        <ul className="mt-1 space-y-1 text-xs text-slate-200">
                          {voicePreview.draft.parts.map((part, index) => {
                            const needsReview = isVoiceFieldUncertain(
                              `parts.${index}`,
                              part.confidence,
                              voicePreview.draft.uncertainFields,
                            );
                            return (
                              <li key={`part-${index}`}>
                                {part.nameSpoken} × {part.quantity}
                                {part.unit ? ` ${part.unit}` : ''} ·{' '}
                                {Math.round(part.confidence * 100)}%
                                {needsReview && (
                                  <span className="ml-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300">
                                    확인 필요
                                  </span>
                                )}
                              </li>
                            );
                          })}
                          {voicePreview.draft.parts.length === 0 && (
                            <li className="text-slate-500">없음</li>
                          )}
                        </ul>
                      </div>
                    </div>

                    {voicePreview.draft.inspectionNotes.length > 0 && (
                      <div className="text-xs text-slate-300">
                        <span className="font-bold text-slate-400">점검 메모</span>
                        <ul className="mt-1 list-disc pl-4">
                          {voicePreview.draft.inspectionNotes.map((note, index) => (
                            <li key={`inspection-${index}`}>{note}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {voicePreview.draft.recommendedActions.length > 0 && (
                      <div className="text-xs text-slate-300">
                        <span className="font-bold text-slate-400">권장 작업</span>
                        <ul className="mt-1 list-disc pl-4">
                          {voicePreview.draft.recommendedActions.map((action, index) => (
                            <li key={`action-${index}`}>{action}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {voicePreview.draft.uncertainFields.length > 0 && (
                      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                        <strong>확인 필요 항목</strong>
                        <ul className="mt-1 list-disc pl-4">
                          {voicePreview.draft.uncertainFields.map((field, index) => (
                            <li key={`uncertain-${index}`}>
                              {field.path}: {field.reason}
                              {field.confidence !== null
                                ? ` (${Math.round(field.confidence * 100)}%)`
                                : ''}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {voiceApplyConfirm && (
                      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                        <p className="font-bold">
                          현재 입력된 작업 항목을 음성 초안으로 교체하시겠습니까?
                        </p>
                        <p className="mt-1 text-[11px]">
                          기존 메모는 보존하고 음성 초안 메모를 뒤에 추가합니다.
                        </p>
                        <div className="mt-3 flex gap-2">
                          <Button
                            type="button"
                            onClick={commitVoiceDraftToForm}
                            className="h-8 bg-amber-500 text-xs font-black text-slate-950"
                          >
                            교체하고 적용
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => setVoiceApplyConfirm(false)}
                            className="h-8 text-xs"
                          >
                            돌아가기
                          </Button>
                        </div>
                      </div>
                    )}

                    {!voiceApplyConfirm && (
                      <div className="grid gap-2 sm:grid-cols-3">
                        <Button
                          type="button"
                          onClick={applyVoiceDraft}
                          className="h-9 bg-cyan-500 text-xs font-black text-slate-950"
                        >
                          입력폼에 적용
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            setVoicePreview(null);
                            setVoiceUiState('idle');
                            void startVoiceRecording();
                          }}
                          className="h-9 text-xs"
                        >
                          다시 녹음
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            setVoicePreview(null);
                            setVoiceApplyConfirm(false);
                            setVoiceUiState('idle');
                          }}
                          className="h-9 text-xs text-rose-300"
                        >
                          초안 취소
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {appliedVoiceMeta && (
                  <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                    <p className="font-bold">
                      음성 초안이 입력폼에 적용되었습니다. 작업명·수량·가격을 확인한 뒤 저장하세요.
                    </p>
                    <p className="mt-1 text-[10px] font-mono text-slate-400">
                      Draft v{appliedVoiceMeta.draftVersion} · schema {appliedVoiceMeta.schemaVersion}
                    </p>
                    {allAppliedVoicePricesAreZero && (
                      <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs text-amber-200">
                        <input
                          type="checkbox"
                          checked={voiceZeroPriceConfirmed}
                          onChange={(event) =>
                            setVoiceZeroPriceConfirmed(event.target.checked)
                          }
                          className="mt-0.5 h-4 w-4"
                        />
                        <span>
                          음성 항목의 단가와 금액이 모두 0원임을 확인했습니다.
                        </span>
                      </label>
                    )}
                  </div>
                )}
              </section>

              {/* 기본 정비 정보: 일자, 지점, 유형 */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-400 block mb-1">정비 일자</label>
                  <Input
                    type="date"
                    value={serviceDate}
                    onChange={(e) => setServiceDate(e.target.value)}
                    className="h-10 text-xs font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-400 block mb-1">정비 지점</label>
                  <select
                    value={shopId}
                    onChange={(e) => {
                      discardVoiceDraft();
                      setShopId(e.target.value);
                    }}
                    className={`w-full h-10 rounded-lg px-3 text-xs font-bold border ${
                      isEnterprise
                        ? 'border-slate-300 bg-white text-slate-900'
                        : 'border-slate-700 bg-slate-900 text-slate-100'
                    }`}
                  >
                    <option value="yongjeon">진바이크 용전센터</option>
                    <option value="jayang">코아바이크 자양센터</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-400 block mb-1">정비 구분</label>
                  <select
                    value={serviceType}
                    onChange={(e) => setServiceType(e.target.value as any)}
                    className={`w-full h-10 rounded-lg px-3 text-xs font-bold border ${
                      isEnterprise
                        ? 'border-slate-300 bg-white text-slate-900'
                        : 'border-slate-700 bg-slate-900 text-slate-100'
                    }`}
                  >
                    <option value="personal">일반(개인) 정비</option>
                    <option value="rental">렌트 정비</option>
                    <option value="lease">리스 정비</option>
                  </select>
                </div>
              </div>

              {/* 정비 항목 (동적 라인 아이템) */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                      정비 항목 및 공임 ({items.length}개)
                    </h3>
                  </div>
                  <div className="flex items-center gap-1.5 overflow-x-auto max-w-[280px] sm:max-w-none">
                    <span className="text-[11px] text-slate-500 mr-1 shrink-0">자주 쓰는 항목:</span>
                    {COMMON_SERVICE_ITEMS.slice(0, 3).map((preset) => (
                      <button
                        key={preset.name}
                        type="button"
                        onClick={() => addItem(preset)}
                        className={`text-[11px] px-2 py-0.5 rounded border shrink-0 transition ${
                          isIndustrial
                            ? 'border-amber-500/30 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                            : 'border-slate-700 bg-slate-800 text-slate-300 hover:text-white'
                        }`}
                      >
                        + {preset.name.split(' ')[0]}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  {items.map((it, idx) => (
                    <div
                      key={it.id}
                      className={`p-3 rounded-xl border flex flex-wrap sm:flex-nowrap items-center gap-2 ${
                        isEnterprise
                          ? 'border-slate-200 bg-white'
                          : 'border-slate-800 bg-slate-950/40'
                      }`}
                    >
                      <div className="w-6 text-center text-xs font-mono text-slate-500">
                        #{idx + 1}
                      </div>
                      <div className="flex-1 min-w-[140px]">
                        <Input
                          value={it.name}
                          onChange={(e) => updateItem(it.id, 'name', e.target.value)}
                          placeholder="작업 내용 / 부품명"
                          className="h-9 text-xs font-semibold"
                        />
                      </div>
                      <div className="w-16">
                        <Input
                          type="number"
                          min="1"
                          value={it.quantity}
                          onChange={(e) => updateItem(it.id, 'quantity', Number(e.target.value))}
                          placeholder="수량"
                          className="h-9 text-xs text-center font-mono"
                        />
                      </div>
                      <div className="w-24">
                        <Input
                          type="number"
                          step="1000"
                          value={it.unitPrice}
                          onChange={(e) => updateItem(it.id, 'unitPrice', Number(e.target.value))}
                          placeholder="단가"
                          className="h-9 text-xs text-right font-mono"
                        />
                      </div>
                      <div className="w-24 text-right pr-1">
                        <span className="text-xs font-bold font-mono text-slate-200">
                          {Number(it.amount || 0).toLocaleString()}원
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeItem(it.id)}
                        disabled={items.length <= 1}
                        className={`p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-30 disabled:cursor-not-allowed`}
                        title="항목 삭제"
                      >
                        <Trash size={15} />
                      </button>
                    </div>
                  ))}
                </div>

                <Button
                  type="button"
                  variant="outline"
                  onClick={() => addItem()}
                  className="w-full h-9 rounded-xl text-xs font-bold border-dashed border-slate-700 hover:bg-slate-800 text-slate-300"
                >
                  <Plus size={14} className="mr-1" />
                  정비 항목 추가
                </Button>
              </div>

              {/* 결제 정보 및 합계 */}
              <div
                className={`p-4 rounded-xl border space-y-4 ${
                  isEnterprise
                    ? 'border-slate-200 bg-slate-50'
                    : isIndustrial
                      ? 'border-amber-500/30 bg-[#141b26]'
                      : 'border-slate-800 bg-slate-900/50'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-400">총 정비 금액</span>
                  <div className="text-right">
                    <strong
                      className={`text-xl font-black font-mono tabular-nums ${
                        isIndustrial ? 'text-amber-400' : 'text-emerald-400'
                      }`}
                    >
                      {totalAmount.toLocaleString()}원
                    </strong>
                  </div>
                </div>

                <div className="pt-3 border-t border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="text-xs font-bold text-slate-400 block mb-1.5">
                      결제 수단
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => setPaymentMethod('card')}
                        className={`h-9 rounded-lg text-xs font-bold border flex items-center justify-center gap-1 transition ${
                          paymentMethod === 'card'
                            ? isIndustrial
                              ? 'border-amber-500 bg-amber-500 text-slate-950 font-black'
                              : 'border-emerald-500 bg-emerald-500 text-slate-950 font-bold'
                            : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        <CreditCard size={13} />
                        <span>카드</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPaymentMethod('cash')}
                        className={`h-9 rounded-lg text-xs font-bold border flex items-center justify-center gap-1 transition ${
                          paymentMethod === 'cash'
                            ? isIndustrial
                              ? 'border-amber-500 bg-amber-500 text-slate-950 font-black'
                              : 'border-emerald-500 bg-emerald-500 text-slate-950 font-bold'
                            : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        <Banknote size={13} />
                        <span>현금</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPaymentMethod('transfer')}
                        className={`h-9 rounded-lg text-xs font-bold border flex items-center justify-center gap-1 transition ${
                          paymentMethod === 'transfer'
                            ? isIndustrial
                              ? 'border-amber-500 bg-amber-500 text-slate-950 font-black'
                              : 'border-emerald-500 bg-emerald-500 text-slate-950 font-bold'
                            : 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        <WalletCards size={13} />
                        <span>이체</span>
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="text-xs font-bold text-slate-400 block mb-1.5">
                      수납 금액
                    </label>
                    <Input
                      type="number"
                      step="1000"
                      value={paymentAmount}
                      onChange={(e) => setPaymentAmount(Number(e.target.value))}
                      className="h-9 text-xs font-mono font-bold text-right"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-400 block mb-1">
                    정비 메모 / 특이사항
                  </label>
                  <textarea
                    value={orderNotes}
                    onChange={(e) => setOrderNotes(e.target.value)}
                    placeholder="고객 요청사항 또는 정비 특이사항 메모"
                    rows={5}
                    className="w-full resize-y rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100"
                  />
                </div>

                {/* 즉시 승인 옵션 (관리자/지점장 권한자 전용) */}
                {canDecide ? (
                  <div className="pt-2 border-t border-slate-800 flex items-center justify-between">
                    <div>
                      <span className="text-xs font-bold text-slate-200">즉시 승인 및 매출 반영</span>
                      <p className="text-[11px] text-slate-400">
                        체크 시 검수 대기를 건너뛰고 즉시 승인 완료 상태로 저장됩니다.
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={requestImmediateApproval}
                      onChange={(e) => setRequestImmediateApproval(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-700 text-amber-500 focus:ring-amber-400"
                    />
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    ℹ️ 기본적으로 <strong>[검수 대기]</strong> 상태로 등록되며, 매니저 승인 후 매출에 반영됩니다.
                  </p>
                )}
              </div>

              {submitError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-rose-300 text-xs flex items-center gap-2">
                  <AlertTriangle size={16} className="shrink-0 text-rose-400" />
                  <span>{submitError}</span>
                </div>
              )}

              {/* 제출 버튼 */}
              <div className="flex gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleReturnToLookup}
                  disabled={submitting}
                  className="h-12 px-5 rounded-xl text-xs font-bold border-slate-700 hover:bg-slate-800 text-slate-300"
                >
                  이전으로
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleSubmitOrder()}
                  disabled={submitting || totalAmount <= 0}
                  className={`flex-1 h-12 rounded-xl text-sm font-black flex items-center justify-center gap-2 transition ${
                    isEnterprise
                      ? 'bg-blue-600 hover:bg-blue-500 text-white shadow-md'
                      : isIndustrial
                        ? 'bg-amber-500 hover:bg-amber-400 text-slate-950 font-black shadow-md'
                        : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold'
                  }`}
                >
                  {submitting ? (
                    <>
                      <Spinner className="h-4 w-4" />
                      <span>원자적 전표 커밋 중...</span>
                    </>
                  ) : (
                    <>
                      <Check size={18} strokeWidth={3} />
                      <span>
                        {requestImmediateApproval
                          ? '정비 전표 즉시 승인 등록'
                          : '정비 전표 등록 (검수 대기)'}
                      </span>
                    </>
                  )}
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* 모달 하단 보안 푸터 */}
        <div
          className={`flex items-center justify-between border-t p-3.5 px-6 text-[11px] font-mono ${
            isEnterprise
              ? 'border-slate-100 bg-slate-50 text-slate-500'
              : 'border-slate-800/80 bg-slate-950/80 text-slate-400'
          }`}
        >
          <span>멱등성 식별키: {idempotencyKey.slice(0, 8)}...</span>
          <span>D1 Batch 원자적 트랜잭션 보장</span>
        </div>
      </div>
    </div>
  );
}
