"""セリフ音声の音素ラベル (LAB) から口パクの口形タイムラインを作る。

背景
----
音量 (RMS) の口パクは「開け / 半開け / 閉じ」しか出せず、母音の形 (あ・い・う・え・お) が
分からない。VOICEPEAK (出力設定 →「セリフをファイルに保存」→ LAB) や、アプリ内の VOICEVOX 合成
(`/audio_query` のモーラ時刻、`voicevox_query_to_lab`) から音素ごとの時刻が取れれば、
歌唱判定 MIDI (midi_lipsync) と同じ「1 フレーム 1 文字の口形列」に落とせる。

LAB の形式 (HTK)
----------------
1 行 = ``開始 終了 音素``。時刻は 100 ナノ秒単位の整数 (``500000`` = 0.05 秒)。小数を含む
ファイルは秒とみなす。音素は OpenJTalk の表記:

- 母音 ``a i u e o`` (大文字 ``A I U E O`` は無声化した母音) / ``N`` (ん) / ``cl`` (っ)
- 無音 ``pau`` ``sil`` (VOICEPEAK は前後の無音を書かず、最初の音素が 0.05 秒から始まる)
- それ以外は子音 (``k`` ``sh`` ``ch`` ``ts`` ``ry`` …)

口形の決め方
------------
- 母音 → その母音。無声化した母音も同じ形 (口の形は作っている)。
- 唇を閉じる子音 (m / b / p 系) → 前半を「閉じ (n)」、残りを次の母音。
- ん / っ → 後半を「閉じ」、前半は直前の母音のまま。
- ほかの子音 → 次の母音の形 (先取り)。最後の子音なら直前の母音。
- 無音 → 休符 (``-``、カットで選んだ口)。ただし声と声の間の短い無音は、直前の母音でつなぐ。

閉じる量は「口を閉じる感度」(``closing_params``、MIDI 口パクと共通) で変わる。
"""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

from .midi_lipsync import REST, Segment, closing_params, shapes_for_frames

_VOWELS = {"a", "i", "u", "e", "o"}
_SILENCE = {"pau", "sil", "silb", "sile", "sp", "br", ""}
_BILABIAL = {"m", "my", "b", "by", "p", "py"}
_CLOSING_MORA = {"N", "cl", "q"}

# LAB の終わりが音声より明らかに長い (音声だけ差し替えた古い LAB) ときは使わない。
LAB_OVERRUN_TOLERANCE_SEC = 0.5


def parse_lab(text: str) -> list[tuple[float, float, str]]:
    """LAB テキスト → [(開始秒, 終了秒, 音素)]。読めない行は飛ばす。"""
    rows: list[tuple[str, str, str]] = []
    for line in str(text or "").splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        rows.append((parts[0], parts[1], parts[2]))
    if not rows:
        return []
    in_seconds = any("." in a or "." in b for a, b, _ in rows)
    scale = 1.0 if in_seconds else 1e-7
    out: list[tuple[float, float, str]] = []
    for a, b, ph in rows:
        try:
            start = float(a) * scale
            end = float(b) * scale
        except ValueError:
            continue
        if end > start:
            out.append((start, end, ph))
    out.sort(key=lambda item: item[0])
    return out


def _vowel_of(ph: str) -> str | None:
    low = ph.lower()
    if ph in ("A", "I", "U", "E", "O") or low in _VOWELS:
        return low
    return None


def _is_silence(ph: str) -> bool:
    return ph.lower() in _SILENCE


def lab_segments(phonemes: list[tuple[float, float, str]], close_sensitivity: float = 0.5) -> list[Segment]:
    """音素列 → 口形セグメント (秒)。無音の区間はセグメントを作らない (= 休符)。"""
    params = closing_params(close_sensitivity)
    # 次の母音を引くための索引 (無音を越えては先取りしない)
    next_vowel: list[str | None] = [None] * len(phonemes)
    upcoming: str | None = None
    for i in range(len(phonemes) - 1, -1, -1):
        ph = phonemes[i][2]
        if _is_silence(ph):
            upcoming = None
            continue
        vowel = _vowel_of(ph)
        if vowel:
            upcoming = vowel
        next_vowel[i] = upcoming

    segments: list[Segment] = []
    prev_vowel: str | None = None
    closed_ratio = params["closed_ratio"]
    for i, (start, end, ph) in enumerate(phonemes):
        dur = end - start
        if _is_silence(ph):
            # 声と声の間の短い無音は、直前の母音のまま口を開けておく。
            has_next = i + 1 < len(phonemes) and not _is_silence(phonemes[i + 1][2])
            if prev_vowel and has_next and dur < params["gap_bridge_sec"]:
                segments.append(Segment(start, end, prev_vowel))
            else:
                prev_vowel = None
            continue
        vowel = _vowel_of(ph)
        if vowel:
            segments.append(Segment(start, end, vowel))
            prev_vowel = vowel
            continue
        follow = next_vowel[i] or prev_vowel or "a"
        if ph in _CLOSING_MORA:
            # ん / っ: 前半は直前の母音、後半を閉じる。
            closed = dur * closed_ratio
            hold = prev_vowel or follow
            if dur - closed > 1e-9:
                segments.append(Segment(start, end - closed, hold))
            if closed > 1e-9:
                segments.append(Segment(end - closed, end, "n"))
            continue
        if ph.lower() in _BILABIAL:
            # 唇を閉じる子音: 前半を閉じ、残りは次の母音へ開いていく。
            closed = dur * closed_ratio
            if closed > 1e-9:
                segments.append(Segment(start, start + closed, "n"))
            if dur - closed > 1e-9:
                segments.append(Segment(start + closed, end, follow))
            continue
        segments.append(Segment(start, end, follow))
    return segments


def lab_shapes_for_cut(
    phonemes: list[tuple[float, float, str]],
    *,
    frame_count: int,
    fps: float,
    audio_delay_sec: float = 0.0,
    close_sensitivity: float = 0.5,
) -> str:
    """カットのフレームごとの口形列。音声はカット頭から ``audio_delay_sec`` 遅れて始まる。

    マイナスなら声の頭を詰める (カット頭で音声はもう ``-audio_delay_sec`` 秒進んでいる)。
    """
    segments = lab_segments(phonemes, close_sensitivity)
    delay = float(audio_delay_sec or 0.0)
    return shapes_for_frames(
        segments,
        start_sec=0.0,
        frame_count=frame_count,
        fps=fps,
        time_map=lambda t: t - delay,
    )


def lab_path_for_audio(audio_path: Path) -> Path:
    """音声と同じ名前の LAB (``foo.wav`` → ``foo.lab``)。"""
    return audio_path.with_suffix(".lab")


_CACHE_LOCK = threading.Lock()
_LAB_CACHE: dict[str, tuple[int, list[tuple[float, float, str]]]] = {}


def load_lab(path: Path) -> list[tuple[float, float, str]]:
    """LAB を読む (mtime キャッシュ)。文字コードは UTF-8 → CP932 の順に試す。"""
    stat = path.stat()
    key = str(path)
    with _CACHE_LOCK:
        hit = _LAB_CACHE.get(key)
        if hit and hit[0] == stat.st_mtime_ns:
            return hit[1]
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "cp932"):
        try:
            text = raw.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    phonemes = parse_lab(text)
    with _CACHE_LOCK:
        _LAB_CACHE[key] = (stat.st_mtime_ns, phonemes)
    return phonemes


_DURATION_CACHE: dict[str, tuple[int, float | None]] = {}


def audio_duration_cached(audio_path: Path) -> float | None:
    """音声の長さ (秒、mtime キャッシュ)。WAV はヘッダから読み、それ以外は ffprobe。"""
    try:
        stat = audio_path.stat()
    except OSError:
        return None
    key = str(audio_path)
    with _CACHE_LOCK:
        hit = _DURATION_CACHE.get(key)
        if hit and hit[0] == stat.st_mtime_ns:
            return hit[1]
    duration: float | None = None
    if audio_path.suffix.lower() == ".wav":
        import wave

        try:
            with wave.open(str(audio_path), "rb") as handle:
                rate = handle.getframerate()
                duration = handle.getnframes() / rate if rate else None
        except (wave.Error, EOFError, OSError):
            duration = None
    if duration is None:
        try:
            from .export_video import audio_duration_seconds

            duration = audio_duration_seconds(audio_path)
        except Exception:  # noqa: BLE001 - 長さが取れなくても LAB は使う
            duration = None
    with _CACHE_LOCK:
        _DURATION_CACHE[key] = (stat.st_mtime_ns, duration)
    return duration


def lab_matches_audio(phonemes: list[tuple[float, float, str]], audio_duration_sec: float | None) -> bool:
    """LAB の終わりが音声の長さを大きく超えていなければ使ってよい。"""
    if not phonemes:
        return False
    if audio_duration_sec is None or audio_duration_sec <= 0:
        return True
    return phonemes[-1][1] <= audio_duration_sec + LAB_OVERRUN_TOLERANCE_SEC


# =============================================================================
# VOICEVOX: audio_query → LAB
# =============================================================================
def voicevox_query_to_lab(query: dict[str, Any]) -> str:
    """VOICEVOX の ``/audio_query`` (合成に使ったもの) から LAB テキストを作る。

    長さは speedScale で割る。前後の無音は prePhonemeLength / postPhonemeLength、
    句の間の無音は pause_mora (pauseLengthScale があれば掛ける)。
    """
    speed = float(query.get("speedScale") or 1.0) or 1.0
    pause_scale = float(query.get("pauseLengthScale") or 1.0)
    rows: list[tuple[float, float, str]] = []
    t = 0.0

    def push(length: float | None, phoneme: str | None) -> None:
        nonlocal t
        if not phoneme or length is None:
            return
        dur = max(0.0, float(length)) / speed
        if dur <= 0:
            return
        rows.append((t, t + dur, phoneme))
        t += dur

    push(query.get("prePhonemeLength"), "pau")
    for phrase in query.get("accent_phrases") or []:
        for mora in phrase.get("moras") or []:
            push(mora.get("consonant_length"), mora.get("consonant"))
            push(mora.get("vowel_length"), mora.get("vowel"))
        pause = phrase.get("pause_mora")
        if pause:
            length = pause.get("vowel_length")
            if query.get("pauseLength") is not None:
                length = query.get("pauseLength")  # 句の間の無音の長さを固定する指定 (新しめの Engine)
            elif length is not None:
                length = float(length) * pause_scale
            push(length, "pau")
    push(query.get("postPhonemeLength"), "pau")
    return "".join(f"{round(a * 1e7)} {round(b * 1e7)} {ph}\n" for a, b, ph in rows)
