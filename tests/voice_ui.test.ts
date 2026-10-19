import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createVoiceDraftFormData,
  canRecordVoice,
  isCurrentVoiceRequest,
  isVoiceFieldUncertain,
  mergeVoiceNotes,
  normalizeVoiceDraftResponse,
  resolveVoiceDisabledReason,
  safeVoiceErrorMessage,
  voiceDraftOrderReference,
  voiceDraftToForm,
} from '../lib/client/voice-draft-form';
import {
  abortVoiceRequest,
  isAcceptedVoiceMime,
  selectVoiceRecorderMime,
  VoiceRecorderSession,
  voiceRecordingUnavailableReason,
  type MediaRecorderLike,
} from '../lib/client/voice-recorder';

function validResponse() {
  return {
    draftId: 'voice-draft:test',
    draftVersion: 1,
    schemaVersion: '1.0',
    status: 'review',
    shopId: 'yongjeon',
    vehicleId: 'vehicle:test',
    transcript: 'must-not-survive-normalization',
    draft: {
      schemaVersion: '1.0',
      complaint: '시동이 늦게 걸립니다',
      mileageKmSpoken: 12345,
      workItems: [
        { nameSpoken: '점화 플러그 점검', quantity: 1, confidence: 0.91 },
      ],
      parts: [
        { nameSpoken: '점화 플러그', quantity: 2, unit: '개', confidence: 0.72 },
      ],
      inspectionNotes: ['배터리 전압 확인'],
      recommendedActions: ['냉간 시동 재확인'],
      uncertainFields: [
        {
          path: 'parts.0',
          reason: '수량 확인 필요',
          heardAs: null,
          confidence: 0.72,
        },
      ],
    },
  };
}

class FakeRecorder implements MediaRecorderLike {
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: MediaRecorderLike['ondataavailable'] = null;
  onstop: MediaRecorderLike['onstop'] = null;
  onerror: MediaRecorderLike['onerror'] = null;
  startCount = 0;
  stopCount = 0;

  start() {
    this.startCount += 1;
    this.state = 'recording';
  }

  stop() {
    this.stopCount += 1;
    this.state = 'inactive';
    this.onstop?.(new Event('stop'));
  }

  emit(blob: Blob) {
    this.ondataavailable?.(
      Object.assign(new Event('dataavailable'), { data: blob, timecode: 0 }),
    );
  }
}

function recorderFixture() {
  const recorder = new FakeRecorder();
  const stopTrack = vi.fn();
  const onComplete = vi.fn();
  const onError = vi.fn();
  let now = 1_000;
  const session = new VoiceRecorderSession({
    recorder,
    stream: { getTracks: () => [{ stop: stopTrack }] },
    now: () => now,
    onComplete,
    onError,
  });
  return {
    recorder,
    session,
    stopTrack,
    onComplete,
    onError,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('C7 voice recorder capability and lifecycle', () => {
  it('지원 MIME 우선순위의 첫 형식을 선택한다', () => {
    expect(selectVoiceRecorderMime(() => true)).toBe('audio/webm;codecs=opus');
  });

  it('첫 MIME이 미지원이면 다음 지원 형식을 선택한다', () => {
    expect(selectVoiceRecorderMime((type) => type === 'audio/mp4')).toBe('audio/mp4');
  });

  it('isTypeSupported가 없으면 기본 생성자 fallback을 선택한다', () => {
    expect(selectVoiceRecorderMime()).toBeUndefined();
  });

  it('C6가 허용하는 codec 포함 MIME을 허용한다', () => {
    expect(isAcceptedVoiceMime('audio/webm;codecs=opus')).toBe(true);
  });

  it('C6가 허용하지 않는 MIME을 거부한다', () => {
    expect(isAcceptedVoiceMime('audio/aac')).toBe(false);
  });

  it('비보안 컨텍스트는 수기 fallback을 안내한다', () => {
    expect(
      voiceRecordingUnavailableReason({
        isSecureContext: false,
        hasGetUserMedia: true,
        hasMediaRecorder: true,
      }),
    ).toContain('수기 입력');
  });

  it('getUserMedia 미지원은 수기 fallback을 안내한다', () => {
    expect(
      voiceRecordingUnavailableReason({
        isSecureContext: true,
        hasGetUserMedia: false,
        hasMediaRecorder: true,
      }),
    ).toContain('사용할 수 없습니다');
  });

  it('MediaRecorder 미지원은 수기 fallback을 안내한다', () => {
    expect(
      voiceRecordingUnavailableReason({
        isSecureContext: true,
        hasGetUserMedia: true,
        hasMediaRecorder: false,
      }),
    ).toContain('사용할 수 없습니다');
  });

  it('pointerdown에 대응하는 start는 한 번만 실행된다', () => {
    const fixture = recorderFixture();
    expect(fixture.session.start()).toBe(true);
    expect(fixture.session.start()).toBe(false);
    expect(fixture.recorder.startCount).toBe(1);
    fixture.session.cancel();
  });

  it('정상 stop은 업로드 callback을 한 번 실행한다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/webm' }));
    fixture.advance(1_100);
    expect(fixture.session.stop()).toBe(true);
    expect(fixture.onComplete).toHaveBeenCalledTimes(1);
    expect(fixture.onComplete.mock.calls[0][1]).toBe(2);
  });

  it('pointercancel에 대응하는 cancel은 업로드하지 않는다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/webm' }));
    fixture.session.cancel();
    expect(fixture.onComplete).not.toHaveBeenCalled();
  });

  it('Tap start/stop도 동일 session에서 한 번 업로드한다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/webm' }));
    fixture.session.stop();
    expect(fixture.recorder.startCount).toBe(1);
    expect(fixture.recorder.stopCount).toBe(1);
    expect(fixture.onComplete).toHaveBeenCalledTimes(1);
  });

  it('60초가 되면 자동 stop한다', () => {
    vi.useFakeTimers();
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/webm' }));
    vi.advanceTimersByTime(60_000);
    expect(fixture.recorder.stopCount).toBe(1);
  });

  it('정상 종료 시 모든 track을 stop한다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/webm' }));
    fixture.session.stop();
    expect(fixture.stopTrack).toHaveBeenCalledTimes(1);
  });

  it('dispose 시 track을 stop하고 업로드하지 않는다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.session.dispose();
    expect(fixture.stopTrack).toHaveBeenCalledTimes(1);
    expect(fixture.onComplete).not.toHaveBeenCalled();
  });

  it('modal close/unmount 정리 시 진행 중 request를 abort한다', () => {
    const controller = new AbortController();
    abortVoiceRequest(controller);
    expect(controller.signal.aborted).toBe(true);
  });

  it('정상 종료 후 timer가 다시 stop이나 upload를 실행하지 않는다', () => {
    vi.useFakeTimers();
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/webm' }));
    fixture.session.stop();
    vi.advanceTimersByTime(60_000);
    expect(fixture.recorder.stopCount).toBe(1);
    expect(fixture.onComplete).toHaveBeenCalledTimes(1);
  });

  it('정리 후 중복 stop을 무시한다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.session.cancel();
    expect(fixture.session.stop()).toBe(false);
    expect(fixture.stopTrack).toHaveBeenCalledTimes(1);
  });

  it('빈 Blob은 업로드하지 않고 안전한 오류를 반환한다', () => {
    const fixture = recorderFixture();
    fixture.session.start();
    fixture.session.stop();
    expect(fixture.onComplete).not.toHaveBeenCalled();
    expect(fixture.onError).toHaveBeenCalledTimes(1);
  });

  it('fallback Blob의 실제 MIME이 미지원이면 업로드하지 않는다', () => {
    const fixture = recorderFixture();
    fixture.recorder.mimeType = 'audio/aac';
    fixture.session.start();
    fixture.recorder.emit(new Blob(['audio'], { type: 'audio/aac' }));
    fixture.session.stop();
    expect(fixture.onComplete).not.toHaveBeenCalled();
    expect(fixture.onError).toHaveBeenCalledTimes(1);
  });
});

describe('C7 vehicle, response, and form boundaries', () => {
  it('preview 또는 미적용 상태에는 order 저장 metadata를 만들지 않는다', () => {
    expect(voiceDraftOrderReference(null)).toEqual({});
  });

  it('명시적으로 적용된 최소 Draft metadata만 order 저장 참조로 만든다', () => {
    const preview = normalizeVoiceDraftResponse(validResponse());
    expect(voiceDraftOrderReference(preview.meta)).toEqual({
      voiceDraftId: 'voice-draft:test',
      voiceDraftVersion: 1,
    });
  });

  it('차량 미선택 시 녹음을 금지한다', () => {
    expect(
      canRecordVoice({
        vehicleId: null,
        vehicleShopId: null,
        shopId: 'yongjeon',
        isNewVehicle: false,
        isBusy: false,
      }),
    ).toBe(false);
  });

  it('신규 차량 모드에서 녹음을 금지한다', () => {
    expect(
      canRecordVoice({
        vehicleId: 'vehicle:test',
        vehicleShopId: 'yongjeon',
        shopId: 'yongjeon',
        isNewVehicle: true,
        isBusy: false,
      }),
    ).toBe(false);
  });

  it('선택 차량과 현재 shop이 다르면 녹음을 금지한다', () => {
    expect(
      canRecordVoice({
        vehicleId: 'vehicle:test',
        vehicleShopId: 'jayang',
        shopId: 'yongjeon',
        isNewVehicle: false,
        isBusy: false,
      }),
    ).toBe(false);
  });

  it('처리 중 중복 녹음을 금지한다', () => {
    expect(
      canRecordVoice({
        vehicleId: 'vehicle:test',
        vehicleShopId: 'yongjeon',
        shopId: 'yongjeon',
        isNewVehicle: false,
        isBusy: true,
      }),
    ).toBe(false);
  });

  it('직접 선택된 동일 shop 차량만 녹음을 허용한다', () => {
    expect(
      canRecordVoice({
        vehicleId: 'vehicle:test',
        vehicleShopId: 'yongjeon',
        shopId: 'yongjeon',
        isNewVehicle: false,
        isBusy: false,
      }),
    ).toBe(true);
  });

  it('녹음 가능하면 비활성 사유를 만들지 않는다', () => {
    expect(
      resolveVoiceDisabledReason({
        vehicleId: 'vehicle:test',
        vehicleShopId: 'yongjeon',
        vehicleShopName: '진바이크 용전센터',
        shopId: 'yongjeon',
        isNewVehicle: false,
        isBusy: false,
      }),
    ).toBeNull();
  });

  it('차량 미선택 비활성 사유는 차량 선택을 안내한다', () => {
    const reason = resolveVoiceDisabledReason({
      vehicleId: null,
      vehicleShopId: null,
      shopId: 'yongjeon',
      isNewVehicle: false,
      isBusy: false,
    });
    expect(reason).toContain('차량을 직접 선택');
    expect(reason).not.toContain('지점');
  });

  it('신규 차량 비활성 사유는 기존 차량 선택을 안내한다', () => {
    const reason = resolveVoiceDisabledReason({
      vehicleId: null,
      vehicleShopId: null,
      shopId: 'yongjeon',
      isNewVehicle: true,
      isBusy: false,
    });
    expect(reason).toContain('신규 등록 차량');
    expect(reason).toContain('기존 차량');
  });

  it('지점 불일치 비활성 사유는 차량 소속 지점명과 조치를 알려준다', () => {
    const reason = resolveVoiceDisabledReason({
      vehicleId: 'vehicle:test',
      vehicleShopId: 'jayang',
      vehicleShopName: '코아바이크 자양센터',
      shopId: 'yongjeon',
      isNewVehicle: false,
      isBusy: false,
    });
    expect(reason).toContain('코아바이크 자양센터');
    expect(reason).toContain('정비 지점');
    expect(reason).not.toContain('차량을 직접 선택');
  });

  it('지점명이 없으면 지점 불일치 사유를 일반 문구로 대체한다', () => {
    const reason = resolveVoiceDisabledReason({
      vehicleId: 'vehicle:test',
      vehicleShopId: 'jayang',
      vehicleShopName: null,
      shopId: 'yongjeon',
      isNewVehicle: false,
      isBusy: false,
    });
    expect(reason).toContain('다른 지점');
    expect(reason).not.toContain('null');
  });

  it('처리 중 비활성 사유는 지점 불일치로 오인되지 않는다', () => {
    const reason = resolveVoiceDisabledReason({
      vehicleId: 'vehicle:test',
      vehicleShopId: 'yongjeon',
      vehicleShopName: '진바이크 용전센터',
      shopId: 'yongjeon',
      isNewVehicle: false,
      isBusy: true,
    });
    expect(reason).toContain('음성 처리가 끝난 뒤에');
    expect(reason).not.toContain('지점');
  });

  it('비활성 사유는 canRecordVoice 판정과 어긋나지 않는다', () => {
    const cases = [
      { vehicleId: 'vehicle:test', vehicleShopId: 'yongjeon', isNewVehicle: false, isBusy: false },
      { vehicleId: null, vehicleShopId: null, isNewVehicle: false, isBusy: false },
      { vehicleId: 'vehicle:test', vehicleShopId: 'jayang', isNewVehicle: false, isBusy: false },
      { vehicleId: 'vehicle:test', vehicleShopId: 'yongjeon', isNewVehicle: true, isBusy: false },
      { vehicleId: 'vehicle:test', vehicleShopId: 'yongjeon', isNewVehicle: false, isBusy: true },
    ];
    for (const partial of cases) {
      const input = { ...partial, shopId: 'yongjeon' };
      expect(resolveVoiceDisabledReason(input) === null).toBe(
        canRecordVoice(input),
      );
    }
  });

  it('FormData에 명시적 shopId, vehicleId, audio, duration을 넣는다', () => {
    const form = createVoiceDraftFormData({
      shopId: 'yongjeon',
      vehicleId: 'vehicle:test',
      audio: new Blob(['audio'], { type: 'audio/webm' }),
      durationSeconds: 4,
    });
    expect(form.get('shopId')).toBe('yongjeon');
    expect(form.get('vehicleId')).toBe('vehicle:test');
    expect(form.get('audio')).toBeInstanceOf(File);
    expect(form.get('durationSeconds')).toBe('4');
  });

  it('generation이 다른 stale response를 거부한다', () => {
    expect(
      isCurrentVoiceRequest({
        requestGeneration: 1,
        currentGeneration: 2,
        requestShopId: 'yongjeon',
        currentShopId: 'yongjeon',
        requestVehicleId: 'vehicle:test',
        currentVehicleId: 'vehicle:test',
      }),
    ).toBe(false);
  });

  it('차량이나 shop이 변경된 response를 거부한다', () => {
    expect(
      isCurrentVoiceRequest({
        requestGeneration: 1,
        currentGeneration: 1,
        requestShopId: 'yongjeon',
        currentShopId: 'jayang',
        requestVehicleId: 'vehicle:test',
        currentVehicleId: 'vehicle:changed',
      }),
    ).toBe(false);
  });

  it('현재 request만 수락한다', () => {
    expect(
      isCurrentVoiceRequest({
        requestGeneration: 2,
        currentGeneration: 2,
        requestShopId: 'yongjeon',
        currentShopId: 'yongjeon',
        requestVehicleId: 'vehicle:test',
        currentVehicleId: 'vehicle:test',
      }),
    ).toBe(true);
  });

  it('server response를 preview와 최소 metadata로 정규화한다', () => {
    const preview = normalizeVoiceDraftResponse(validResponse());
    expect(preview.meta).toEqual({
      draftId: 'voice-draft:test',
      draftVersion: 1,
      schemaVersion: '1.0',
      shopId: 'yongjeon',
      vehicleId: 'vehicle:test',
    });
    expect(preview.draft.complaint).toBe('시동이 늦게 걸립니다');
  });

  it('transcript와 provider 내부값을 preview state에 보존하지 않는다', () => {
    const preview = normalizeVoiceDraftResponse({
      ...validResponse(),
      upstreamResponse: { raw: true },
    });
    expect(Object.hasOwn(preview, 'transcript')).toBe(false);
    expect(Object.hasOwn(preview, 'upstreamResponse')).toBe(false);
  });

  it('workItems와 parts를 각각 독립된 폼 행으로 만든다', () => {
    let id = 0;
    const result = voiceDraftToForm(
      normalizeVoiceDraftResponse(validResponse()),
      () => `voice:${++id}`,
    );
    expect(result.items.map((item) => item.name)).toEqual([
      '점화 플러그 점검',
      '점화 플러그',
    ]);
    expect(result.items.map((item) => item.id)).toEqual(['voice:1', 'voice:2']);
  });

  it('모든 Voice 항목 가격과 금액은 0이다', () => {
    const result = voiceDraftToForm(normalizeVoiceDraftResponse(validResponse()));
    expect(result.items.every((item) => item.unitPrice === 0)).toBe(true);
    expect(result.items.every((item) => item.amount === 0)).toBe(true);
  });

  it('AI 숫자를 가격으로 추론하지 않는다', () => {
    const response = validResponse();
    response.draft.workItems[0].nameSpoken = '3만원 오일 교환';
    const result = voiceDraftToForm(normalizeVoiceDraftResponse(response));
    expect(result.items[0]).toMatchObject({ unitPrice: 0, amount: 0 });
  });

  it('complaint, mileage, notes, actions를 transcript 없이 메모로 만든다', () => {
    const result = voiceDraftToForm(normalizeVoiceDraftResponse(validResponse()));
    expect(result.notes).toContain('[고객 불편사항]');
    expect(result.notes).toContain('12345 km');
    expect(result.notes).toContain('[점검 메모]');
    expect(result.notes).toContain('[권장 작업]');
    expect(result.notes).not.toContain('must-not-survive');
  });

  it('기존 메모를 보존하고 Voice 메모를 뒤에 추가한다', () => {
    expect(mergeVoiceNotes('기존 메모', '음성 메모')).toBe(
      '기존 메모\n\n음성 메모',
    );
  });

  it('confidence 0.8 미만은 확인 필요로 판정한다', () => {
    const preview = normalizeVoiceDraftResponse(validResponse());
    expect(isVoiceFieldUncertain('parts.0', 0.72, preview.draft.uncertainFields)).toBe(
      true,
    );
  });

  it('uncertainFields 경로도 확인 필요로 판정한다', () => {
    const preview = normalizeVoiceDraftResponse(validResponse());
    expect(isVoiceFieldUncertain('parts.0', 0.95, preview.draft.uncertainFields)).toBe(
      true,
    );
  });

  it('중첩 uncertainFields 경로도 부모 항목에 표시한다', () => {
    const preview = normalizeVoiceDraftResponse(validResponse());
    preview.draft.uncertainFields[0].path = 'workItems.0.quantity';
    expect(
      isVoiceFieldUncertain('workItems.0', 0.95, preview.draft.uncertainFields),
    ).toBe(true);
  });

  it('nested API 오류는 안전한 message만 사용한다', () => {
    expect(
      safeVoiceErrorMessage({
        error: { code: 'VOICE_NOT_CONFIGURED', message: '음성 처리 서비스가 설정되지 않았습니다.' },
        stack: 'do-not-show',
      }),
    ).toBe('음성 처리 서비스가 설정되지 않았습니다.');
  });

  it('비정상 API 오류는 일반 fallback으로 제한한다', () => {
    expect(safeVoiceErrorMessage({ upstream: 'raw-body' })).toContain('수기 입력');
  });
});
