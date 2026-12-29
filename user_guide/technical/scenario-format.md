# シナリオ形式

シナリオは `projects/<project_id>/scenarios/main.json` に保存されます。
シナリオは `scenes[]` 配列でまとめられ、各シーンは背景動画 / BGM のメディアコンテキストを持ち、その中に **カット列 (`cuts`)** / **テロップ列 (`telops`)** / **効果音列 (`soundEffects`)** が並列で並びます。テロップ・効果音はカットの境界に縛られず、シーン全体に対して任意区間に置けます。

## 全体構造

```jsonc
{
  "version": 4,
  "title": "sample",
  "scenes": [
    {
      "id": "scene_001",
      "title": "シーン1",
      "background": "",
      "videoTrack": {
        "src": "assets/videos/loop.mp4",
        "muted": true,
        "fit": "cover",
        "trimStartSec": 0,
        "trimEndSec": null,
        "loop": "loop",
        "speed": 1.0
      },
      "bgmTracks": [
        {
          "src": "assets/audio/bgm.wav",
          "volume": 0.6,
          "trimStartSec": 0,
          "fadeInSec": 1.0,
          "fadeOutSec": 1.5,
          "useForLipSync": false,
          "lipSyncCharacterIds": [],
          "lipSyncMidi": null,
          "lipSyncMidiExtra": []
        }
      ],
      "soundEffects": [
        {
          "id": "se_001",
          "src": "assets/sound_effects/door.wav",
          "startFrame": 48,
          "volume": 1.0
        }
      ],
      "videoLayers": [
        {
          "id": "vl_001",
          "src": "assets/videos/title.mp4",
          "startFrame": 0,
          "trimStartSec": 0.0,
          "trimEndSec": 3.0,
          "speed": 1.0,
          "loop": false,
          "loopDurationFrame": null,
          "loopOffsetSec": 0.0,
          "fit": "contain",
          "scale": 1.0,
          "offsetX": 0,
          "offsetY": 0,
          "layer": "above_fg",
          "opacity": 1.0,
          "fadeInEnabled": false,
          "fadeInSec": 0.5,
          "fadeOutEnabled": true,
          "fadeOutSec": 0.8,
          "muted": false,
          "volume": 1.0
        }
      ],
      "bpm": null,
      "cuts": [],
      "telops": []
    }
  ]
}
```

| 項目 | 説明 |
| --- | --- |
| `version` | シナリオ形式のバージョン |
| `title` | シナリオ名 |
| `scenes` | シーン配列。1 シナリオに複数シーンを並べられる |

## シーン

| 項目 | 説明 |
| --- | --- |
| `id` | シーン ID (内部参照用) |
| `title` | UI に表示するシーン名 |
| `background` | 静止画背景パス (videoTrack を使う場合は空でも可) |
| `videoTrack` | 動画背景。`fit` (cover/contain/fit)、`muted`、`loop`、`trim`、`speed` を持つ |
| `bgmTracks` | BGM 配列。`volume` / `trimStartSec` / `fadeInSec` / `fadeOutSec` / `useForLipSync` / `lipSyncCharacterIds` / `lipSyncMidi` / `lipSyncMidiExtra` / `loop` を持つ |
| `visualizer` | ビジュアライザ。`enabled` / `pluginKey` / `audioTrackId` (BGM の `src`) / `layer` (`below_bg` / `above_bg` / `above_chars` / `above_fg`) / `params`。重ねがけの 2 枚目以降は `extraLayers` に同じ形の配列で入る (最大 7、後ろほど手前)。**1 枚だけのときは `extraLayers` を出力しない** |
| `soundEffects` | 効果音配列。`{ id, src, startFrame, durationFrame, loop, fadeInSec, fadeOutSec, audioOffsetSec, volume, linkedCutId }` を持つ。詳細は下記 |
| `videoLayers` | 動画レイヤー配列。短いクリップ (タイトル / トランジション / 解説動画) を任意区間に置く。下記参照 |
| `bpm` | 任意。テロップやモーションの拍合わせに使用 |
| `breath` / `bpmBob` | 体の揺れ。`breath = { amplitudePx, periodSec }`、`bpmBob = { amplitudePx, style, hold, rate, bpmSource, onlyWhileSinging, target }` (各項目はキャラの `bob` と同じ意味。`bpmSource: "manual"` のテンポは `bpm`) |
| `cuts` | カット配列 |
| `telops` | テロップ配列 (カットと独立) |
| `laneCounts` | 任意。タイムラインの段 (レーン) 数を種別ごとに保持する表示用設定 `{ telop, soundEffect, videoLayer }`。各項目の `lane` と対で使う |

`bgmTracks[].useForLipSync` を ON にしたトラックは出力ミックスから外れ、口パク解析の入力になります (歌唱+伴奏を分けて納品する場合などに使用)。`lipSyncCharacterIds` (素材キャラ ID の配列) を指定するとそのキャラ専用の入力になり、話者かどうかに関係なくそのキャラの口を動かします (デュエット用。複数トラック可)。`lipSyncCharacterIds` が空の口パク入力は話者用で、1 シーンにつき 1 トラックだけです。

`bgmTracks[].showInMeter` はプレビュー下の音量メーターに表示するトラック (1 シーン 1 本、口パクとは独立) です。UI の「トリム (ms)」は `trimStartSec` (秒) として保存されます。

`bgmTracks[].lipSyncMidi` は歌唱判定 MIDI による口パクです。

```json
"lipSyncMidi": {
  "src": "projects/<id>/assets/midi/song.mid",
  "offsetMs": -120,
  "tracks": [
    { "index": 1, "characterIds": ["maki"] },
    { "index": 2, "characterIds": ["moca"], "language": "en" }
  ]
}
```

MIDI の時刻はそのトラックの音源ファイルの時刻 (トリム・ループ込み) に対応し、`offsetMs` だけずらします (+ で遅らせる)。`tracks[].index` は MIDI ファイル内のトラック番号 (0 始まり)。`tracks[].language` は歌詞の言語 (`ja` / `en`。省略時は歌詞から自動判定)。2 つ目以降の MIDI は `bgmTracks[].lipSyncMidiExtra` に、同じ形のオブジェクトの配列で持ちます (`offsetMs` も MIDI ごと)。同じキャラを複数の MIDI に割り当てると、休符のところだけ後ろの MIDI で補います (`lipSyncMidi` → `lipSyncMidiExtra` の順に優先)。`lipSyncMidi` が空なら読み込み時に先頭を繰り上げます。MIDI に割り当てたキャラは、キャラ専用の口パク入力より MIDI が優先されます。カットに話者音声 (`cut.audio`) があれば、そのカットの話者はセリフ音声で口パクします。詳細は [歌・デュエットの口パク](../tutorials/singing-lipsync.md)。`loop` を ON にするとシーン終端まで素材を繰り返し再生します (複数 BGM が ON でも排他ではなく、それぞれ独立にループ)。

`soundEffects[]` はシーン中の任意位置に置ける効果音で、`startFrame` から `durationFrame` フレームだけ再生されます。`durationFrame=0` はアセット末尾までの自然終了。`loop=true` で素材長 < 区間長のとき素材を繰り返し、`audioOffsetSec` で素材内の頭出し位置 (= 素材の途中から鳴らす) を指定できます。`fadeInSec` / `fadeOutSec` は区間全体の先頭と末尾にだけ掛かります (= ループ反復の境目には掛けない)。同じ時刻に複数の効果音を重ねることもできます。書き出しでは `adelay` + `volume` + `atrim` で `amix` に合流します。

### videoLayers

`scene.videoLayers[]` は `scene.videoTrack` (背景動画) と違い、シーン中の任意区間に置ける短いクリップを表します。フェード / 配置 / 拡縮 / z 位置 (キャラの前 or 後ろ) を指定でき、書き出しでは GL plane として焼き、音声は ffmpeg amix に合流します。

| 項目 | 説明 |
| --- | --- |
| `id` | 内部 ID (`vl_xxxxx`) |
| `src` | manifest 経由で解決される動画パス (`assets/videos/...`) |
| `startFrame` | シーン頭からの配置フレーム (= タイムライン上の位置) |
| `trimStartSec` / `trimEndSec` | 動画素材内の使用範囲秒。`trimEndSec=null` は素材末尾まで |
| `speed` | 再生速度 (0.25〜4.0、既定 1.0) |
| `loop` | true で使用範囲を繰り返す |
| `loopDurationFrame` | ループ時のタイムライン上の長さ (フレーム)。`null` は 1 回分 |
| `loopOffsetSec` | ループの 1 周目の頭出し (使用範囲の先頭からの秒)。ループ中のクリップを分割した続き側などに入る |
| `fit` | `contain` / `cover` / `fill` |
| `scale` | fit 適用後の追加倍率 (縦横比維持、0.05〜4.0) |
| `offsetX` / `offsetY` | 中央アンカーからのピクセルオフセット (+X=右、+Y=下、±2000) |
| `layer` | `above_bg` (背景の上) / `above_fg` (前景の上) の 2 択 |
| `opacity` | フェード前のベース不透明度 (0.0〜1.0) |
| `fadeInEnabled` / `fadeInSec` | フェードインの有無と秒数 (0〜60) |
| `fadeOutEnabled` / `fadeOutSec` | フェードアウトの有無と秒数 (0〜60) |
| `muted` / `volume` | 音声ミュートと音量 (0.0〜2.0) |

`durationFrame` は持たず、タイムライン上の長さは `(trimEndSec - trimStartSec) / speed`、ループ中は `loopDurationFrame` です。同一 `layer` 内では時間軸の重なり禁止 (UI のドラッグ / 複製は隣接位置にスナップ吐き出し)。異なる `layer` であれば時間軸で重ねられます。

書き出しの映像は client 側で per-layer `WebCodecsVideoProvider` を起動して frame を GL に焼き、音声は server 側で `-ss trim / -t span` + (ループ・速度変更時は `aloop` / `atempo`) + `adelay startFrame換算ms` + `volume` で `amix` に合流します (音声ストリーム無しの動画は ffprobe で自動判定して amix から除外)。

## カット

```jsonc
{
  "id": "cut_001",
  "startFrame": 0,
  "durationFrame": 72,
  "audio": "projects/default/assets/audio/voice.wav",
  "audioDelaySec": 0,
  "transition": { "type": "crossfade", "durationFrame": 12 },
  "speakerCharacterId": "character_1",
  "coSpeakers": [
    { "characterId": "character_2", "audio": "projects/default/assets/audio/voice2.wav", "audioDelaySec": 0.5 }
  ],
  "state": { /* ... */ }
}
```

| 項目 | 説明 |
| --- | --- |
| `id` | カット ID |
| `startFrame` | シーン上のカット開始フレーム (project fps = 24 固定) |
| `durationFrame` | カットの表示フレーム数 (最小 1 frame) |
| `audio` | 音声素材のパス。空文字なら無音 |
| `audioDelaySec` | 発話ディレイ (秒)。話者音声 (`audio`) を冒頭から遅らせて鳴らす。既定 `0`。カット尺を越える値はクランプ。**マイナス** (下限 `-10`) は声の頭を詰める = 音声をその秒数ぶん途中から鳴らす。preview / export / 口パク共通 |
| `transition` | カット入りトランジション (下記)。`null` / `{type:"none"}` で無効 |
| `speakerCharacterId` | 話者キャラクターのカット内 ID |
| `coSpeakers` | 同時に話すキャラ (最大 8)。`characterId` (カット内 ID) / `audio` (そのキャラの声。空なら声なし) / `audioDelaySec` (そのキャラの声だけの発話ディレイ。マイナスで声の頭を詰める)。声は話者音声に重ねて mux し、口パクはそれぞれの声 (同名 `.lab` があれば母音) で動く。非話者として暗くせず、話者名は「・」でつなぐ。セリフ本文・字幕はメインの話者のまま。メインの話者と同じキャラ・カットに居ないキャラの項目は無視。**居ないカットではキーを出力しない** |
| `state` | 背景・セリフ・キャラクター状態 |

> **タイムコードはフレームベース**: スキーマ上はすべて `startFrame` / `durationFrame` で管理し、UI の表示は `MM:SS.FF` (`bindTimecodeInput` でフォーム入力をフレームへ正規化) です。書き出し fps は 8 / 12 / 24 から独立に選べます。

### transition (カット入りトランジション)

```jsonc
{
  "type": "wipe",          // none | crossfade | wipe | whiteout | blackout | crosszoom
  "durationFrame": 12,     // 効果全体の長さ (project fps = 24)
  "wipeDirection": "right" // type=wipe のみ: right | left | up | down
}
```

| 項目 | 説明 |
| --- | --- |
| `type` | 効果種別。`none` で無効 |
| `durationFrame` | 効果全体の長さ (フレーム)。**境界をまたいで前カット末尾と現カット先頭に半分ずつ** 割り当てられる |
| `wipeDirection` | `wipe` のときのワイプ方向。既定 `right` |

トランジションは「直前のカット → このカット」をつなぐ演出で、カット境界を中心に前後 `durationFrame/2` ずつをシェアします。描画は前カット・現カットの両シーンを毎フレーム合成する **フルライブ** 方式 (口パク / 目パチ / モーション / BPM 揺れが両カットで継続)。先頭カット (前カット無し) では境界をまたげないので、`whiteout` / `blackout` は単色からのフェードインになります。書き出し経路も同じ合成で再現されます (隣接 = gap 無しのカット間のみ)。

## state

```json
{
  "background": "assets/backgrounds/white.png",
  "showSpeechBox": true,
  "text": "こんにちは",
  "characters": [],
  "textStyle": {},
  "foreground": ""
}
```

| 項目 | 説明 |
| --- | --- |
| `background` | カット用の静止画背景 (シーンの `videoTrack` がない場合に使用) |
| `backgroundColor` / `backgroundColorOpacity` | 背景画像が無いときに表示される単色塗りつぶし |
| `backgroundBlurPx` | 背景画像への Gaussian blur (0 で無効) |
| `foreground` | カット最前面のオーバーレイ画像 (任意) |
| `foregroundX` / `foregroundY` | 前景画像の左上の表示位置 (px, 0,0 = 画面左上、2026-06 追加)。`null` (未指定) なら中央配置。キャラの `character.x/y` と同じ座標ルール |
| `foregroundScale` | 前景の拡大率 (2026-09 追加)。`1.0` = 画面に収まるサイズ (contain フィット)。範囲 0.05〜4.0。**既定値 1.0 のときはキー自体が出力されない** |
| `backgroundX` / `backgroundY` | 背景画像の左上の表示位置 (px, 2026-09 追加)。`null` (未指定) なら中央配置。**既定 (null) のときはキー自体が出力されない** |
| `backgroundScale` | 背景の拡大率 (2026-09 追加)。`1.0` = 画面いっぱい (1920×1080 の cover フィット)。範囲 0.05〜4.0。**既定値 1.0 のときはキー自体が出力されない** |
| `kenBurns` | ケンバーンズ (カット尺いっぱいのズーム / パン、2026-09 追加)。下記参照。**無効かつ既定値のときはキー自体が出力されない** |
| `showSpeechBox` | セリフ枠を表示するかどうか |
| `text` | セリフ本文 |
| `characters` | カット内に登場するキャラクター配列 |
| `textStyle` | セリフ表示設定 |
| `speakerCharacterId` | セリフの話者として扱うキャラの `id` |
| `characterEffects` | カット内全キャラに掛かる色フィルター / 光彩 / ドロップシャドウ |
| `characterLayout` | マルチキャラレイアウト設定 (2026-05 追加)。 `{ "pattern": "vertical_2"\|..., "border": { "width", "color", "includeOuter" } }`。`null` で「分割なし」 |
| `editingCharacterId` | 編集中キャラの `id` を per-cut で永続化 (2026-05 追加)。再生→停止→同じカットへ戻った際にセレクタが復元される。記録された `id` がカット内にいなければ index=0 (= 最前面) へフォールバック |
| `motionType` / `motionSettings` | **廃止** (2026-05): scene global motion は撤廃。読込時に話者キャラの `character.motion` へ自動 migration され、normalize 後の JSON にはこれらのキーは出力されない |

### ケンバーンズ (`kenBurns`)

```json
{
  "enabled": true,
  "startScale": 1.2,
  "endScale": 1.0,
  "startX": 0,
  "startY": 0,
  "endX": -80,
  "endY": 0,
  "easing": "ease_in_out"
}
```

| 項目 | 範囲 | 説明 |
| --- | --- | --- |
| `enabled` | bool | `false` なら効果なし |
| `startScale` / `endScale` | 0.05〜4.0 | **画面中央 (960, 540) を基準にした倍率**。`1.0` で等倍 |
| `startX` / `endX` | 任意 (px) | 平行移動量。正で絵が右へ動く |
| `startY` / `endY` | 任意 (px) | 平行移動量。正で絵が下へ動く |
| `easing` | `linear` / `ease_in` / `ease_out` / `ease_in_out` | 補間曲線。既定は `ease_in_out` |

補間はカット先頭 (`t = 0`) からカット末尾 (`t = 1`) まで。適用対象は **背景画像・背景動画・前景・キャラクター・動画レイヤー・ビジュアライザー** (画面固定を宣言したビジュアライザ = コメント欄・ローディング画面・エンドロールを除く) で、セリフ枠・テロップ・背景色の塗りつぶしは対象外 (画面に固定されます)。

## キャラクター状態

```json
{
  "id": "character_1",
  "name": "キャラクター1",
  "characterId": "default",
  "baseId": "default",
  "cheekId": "",
  "eyeId": "open",
  "mouthId": "closed",
  "hairstylePresetId": "long",
  "frontIds": [],
  "removeWhite": true,
  "showCharacter": true,
  "eyeAboveBangs": false,
  "flipX": false,
  "character": {
    "x": 448,
    "y": 0,
    "scale": 1
  }
}
```

| 項目 | 説明 |
| --- | --- |
| `id` | カット内の登場キャラクター ID |
| `name` | カット内表示名 |
| `characterId` | 素材キャラクター定義の ID |
| `baseId` / `cheekId` / `eyeId` / `mouthId` | カテゴリ単位の ID 参照 (`base` / `cheek` / `eye` / `mouth`) |
| `hairstylePresetId` | アセット定義の **髪型プリセット** ID。プリセットの `(baseId, bangsId, backHairId)` がレンダ時に展開される。空文字なら「髪型なし」 (前髪・後ろ髪は表示されず、`baseId` だけで描画) |
| `frontIds` | 前面 (`front/`) のレイヤー ID 配列。複数同時表示が可能 |
| `removeWhite` | 白背景透過を行うかどうか (runtime) |
| `showCharacter` | このキャラクターを表示するかどうか |
| `eyeAboveBangs` | 前髪より目を前に重ねるカット時 ON |
| `flipX` | キャラ本体レイヤー (under / eye / mouth / over) のみを中心軸で左右反転する。光彩・ドロップシャドウは固定の向きを保つ。`character.scale` は負数化しないため、X / Y / 中央寄せ計算は影響を受けない |
| `character.x`, `character.y` | 配置座標 |
| `character.scale` | 拡大率 |
| `motion` | per-character モーション (2026-05 改修)。`{ "type": "shake_x"\|"shake_y"\|"zoom"\|"move", "settings": { ... } }` 形式。未設定 (= キーが無いか `null`) なら「動かない」。旧 cut 単位の `motionType` / `motionSettings` は読込時に話者キャラの `motion` へ自動 migration されます |
| `bob` | per-character の BPM 同期上下ゆれ (2026-06 追加)。`{ "bpm", "amplitudePx", "style", "hold", "rate", "bpmSource", "onlyWhileSinging" }`。`style` = `wave` (既定・常時サイン波) / `bounce` / `hop` / `kick` / `nod` (溜め → 拍で動く)、`hold` = 溜め (0〜0.95)、`rate` = 2 / 1 / 0.5 / 0.25 (BPM に掛ける倍率)、`bpmSource` = `manual` / `midi` (BGM の歌唱判定 MIDI のテンポマップ)、`onlyWhileSinging` = 声が出ているときだけ揺らす、`target` = `position` (既定・全身の位置) / `stretch` (キャラ定義の伸縮範囲を伸び縮み。振幅は範囲の上端が動く px)。振幅 0、または `manual` で BPM 0 / 未設定 (`null`) なら無効。`motion` とは独立に加算されるため、移動・拡大と併用できる。位相はシーン内通算秒で計算し、カットを跨いで連続する |
| `sway` | 揺れピンの強さ `{ "strength": 0〜3 }`。未設定 (`null`) はキャラ定義どおり (= 1)、`0` で止める。揺れピンはキャラ定義の `deform.pins` ([キャラクター定義の変形](#character-deform)) |
| `aura` | オーラ (キャラの特殊効果、2026-10 追加)。`{ "enabled": true, "style": "flame"\|"spike"\|"glow", "color", "color2", "size", "margin", "rise", "intensity", "speed", "detail", "front", "when": "always"\|"speaking", "fadeSec" }`。`size` = 広がる幅 (px、4〜300)、`margin` = 体との間隔 (px、0〜400。この内側には描かない)、`rise` = 炎・筋が伸びる量 (size の倍率、0〜6)、`outward` = 外へ広がる割合 (0 = 平行に真上 〜 1 = 体の中心から放射状)、`density` = 鋭い筋の本数の倍率 (0.2〜3)、`lineCount` / `lineColor` = 集中線の箇所の数 (0〜8) と色、`intensity` = 明るさ (0〜3)、`speed` = 速さ (0〜20)、`detail` = ゆらぎの細かさ (0〜1)、`front` = キャラの前に重ねる量 (0〜1)、`when: "speaking"` = 口パクしているときだけ (消えるまで `fadeSec` 秒)。無効 / 未設定は `null` |
| `lightning` | 雷 (キャラの特殊効果、2026-10 追加)。`{ "enabled": true, "color", "shape": "outward"\|"hug"\|"mix", "margin" (体との間隔 px), "count" (1〜60), "length" (px), "width" (px、0.5〜40), "duration" (1 本が光る秒), "gap" (次に光るまでの間の秒。旧 "frequency" (回/秒) は 1/frequency − duration に読み替え), "branches" (0〜4), "jitter" (0〜1), "front" (0〜1 = キャラの前に出る割合), "when", "fadeSec" }`。無効 / 未設定は `null` |
| `streaks` | 光の筋 (キャラの特殊効果、2026-10 追加)。`{ "enabled": true, "color", "count" (1〜60), "length" (px), "width" (px), "speed" (px/秒), "spread" (キャラの幅に対する倍率), "front" (0〜1), "when", "fadeSec" }`。無効 / 未設定は `null` |
| `lightTransition` | 光の登場・退場 (光の粒で集まる / 飛び散る、2026-12 追加)。`{ "in": { "enabled", "startSec", "gatherSec", "holdSec", "revealSec" }, "out": { "enabled", "glowSec", "scatterSec", "endMarginSec" }, "color", "core", "shade" (0〜1), "intensity" (0〜3), "halo" (0〜2), "density" (0.2〜3), "particleSize" (px), "spread" (キャラの高さに対する倍率), "direction" ("radial" / "up" / "down" / "left" / "right" / "swirl"), "order" ("random" / "top" / "bottom" / "center" / "edge"), "seed" }`。退場はカット終了から逆算。登場も退場も無効 / 未設定は `null` |
| `crop` | マルチキャラレイアウト用の矩形クリップ `{ x, y, width, height }` (1920×1080 絶対座標)。`null` / 未設定なら全画面表示 |
| `layoutSlot` | マルチキャラレイアウトのスロット index (0 始まり)。 編集ダイアログ再開時の表示順を保つために保存 |

#### `motion.settings.move` の構造 (移動モーション)

```json
{
  "type": "move",
  "settings": {
    "move": {
      "startFrame": 0,
      "durationFrame": 48,
      "startX": 0, "startY": 0, "endX": 0, "endY": 0,
      "startOpacity": 0, "endOpacity": 1,
      "startRotation": 0, "endRotation": 360,
      "startScale": 0.5, "endScale": 1.0,
      "pivotX": 960, "pivotY": 540,
      "easing": "easeOut"
    }
  }
}
```

X/Y はキャラ基準位置からの相対オフセット、拡大率はキャラ `character.scale` への乗算係数、透明度・角度は絶対値です。`pivotX/Y` は回転 / 拡大の中心点 (= 1920×1080 絶対座標、デフォルト画面中央)。`easing` は `linear` / `easeIn` / `easeOut` / `easeInOut`。

> 内部的にレンダリングする際は、`baseId` / `hairstylePresetId` などをマニフェストの素材パスへ解決した `base` / `cheek` / `eye` / `mouth` / `bangs` / `back_hair` / `fronts` フィールドが補われます。シナリオ JSON 上は ID 参照だけが永続化されます。
>
> **(リリース前の破壊的変更)** 旧 `bangsId` フィールドは廃止されました (Phase 4+7 で `hairstylePresetId` に置換)。旧プロジェクトを開くと自動で剥がされ、アセット側にデフォルト髪型プリセットがあれば auto-select、なければ「髪型なし」になります。前髪が見えなくなる場合は アセット管理 → 髪型プリセットで定義してください。

## キャラクター定義の voice 紐付け

各キャラクター定義 (`assets/characters/<id>/character_manifest.json` または `projects/<project_id>/assets/characters/<id>/character_manifest.json`) には、ルート直下に `voice` フィールドが任意で入ります。

```json
{
  "id": "tsumugi2",
  "name": "つむぎ2",
  "version": 4,
  "defaults": { "...": "..." },
  "voice": { "id": "voicevox:春日部つむぎ/ノーマル", "emotion": "" }
}
```

| 項目 | 説明 |
| --- | --- |
| `voice.id` | アプリ名 prefix 付き voice ID (`voicevox:{narrator}/{styleName}` または `voicepeak:{narrator}`) |
| `voice.emotion` | VOICEPEAK の感情既定値。VOICEVOX には emotion 概念が無いので空欄 |

紐付けは編集画面の「キャラ管理」ダイアログから設定します。詳細は [音声合成 (VOICEVOX / VOICEPEAK) を使う](../tutorials/voice-synthesis.md) を参照してください。

## キャラクター定義の変形 (deform) {#character-deform}

キャラクター定義のルート直下には、体の変形 (どこを動かすか) を表す `deform` が任意で入ります。編集はキャラ管理ダイアログの「変形を編集…」から行います ([体の一部を動かす](../tutorials/character-deform.md))。設定が無いキャラは `deform` 自体を持ちません。

```json
{
  "deform": {
    "stretch": { "anchorY": 0.55, "topY": 0.18, "volume": 0.5 },
    "pins": [
      { "id": "pin_1", "kind": "sway", "x": 0.22, "y": 0.3, "radius": 0.07,
        "amount": 0.15, "angleDeg": 0, "periodSec": 2.0, "phase": 0.0,
        "target": "bangs", "style": "wind" },
      { "id": "pin_2", "kind": "fixed", "x": 0.5, "y": 0.13, "radius": 0.1,
        "amount": 0.15, "angleDeg": 0, "periodSec": 2.0, "phase": 0.0 }
    ]
  }
}
```

| 項目 | 説明 |
| --- | --- |
| `stretch.anchorY` | 伸縮の基準線 (腰)。レイヤー高さに対する比率 0〜1 (上端 0)。これより下は動かない。既定 1 (= 足元) |
| `stretch.topY` | 伸縮の上端 (首)。これより上は形を保って平行移動する。`null` = 上端なし (頭頂まで伸縮) |
| `stretch.volume` | 体積の保持 0〜1。伸びたとき横を細く、縮んだとき横を太くする度合い |
| `pins[].kind` | `sway` (揺れピン) / `fixed` (固定ピン = 周りの揺れを打ち消す) |
| `pins[].x`, `pins[].y` | ピンの位置。レイヤー幅・高さに対する比率 (左上 0) |
| `pins[].radius` | 影響する円の半径。レイヤー高さに対する比率 |
| `pins[].amount` | 振れ幅。半径に対する比率 0〜0.4 |
| `pins[].angleDeg` | 揺れる向き (度)。0 = 左右、90 = 上下 |
| `pins[].periodSec` | 1 往復の秒数 |
| `pins[].phase` | 位相 0〜1 |
| `pins[].target` | 効かせる板。省略 = `all` (全体) / `hair` (前髪 + 後ろ髪) / `bangs` (前髪) / `backHair` (後ろ髪)。`all` 以外のピンがあるキャラは、前髪・後ろ髪を体と別の板で描く |
| `pins[].style` | 揺れ方。省略 = `sway` (往復) / `wind` (向きの側へ流れたまま、はためく) |

ピンは最大 16 本です。比率で持つので、カットごとの位置・拡大率が変わっても同じ場所を指します。カット側の量は、キャラ設定の `bob.target` (伸縮) と `sway.strength` (揺れピンの強さ) で決まります。

## テキストスタイル

```json
{
  "fontSize": 54,
  "fontFamily": "noto_sans_jp",
  "fontWeight": "regular",
  "align": "left",
  "lines": 2,
  "boxOpacity": 215,
  "speechPlacement": "bottom",
  "boxBorderWidth": 3,
  "boxBorderColor": "#ffffff",
  "boxBackgroundColor": "#14181c",
  "textColor": "#ffffff",
  "textOutlineWidth": 0,
  "textOutlineColor": "#666666",
  "boxOverlayImage": "",
  "speechOffsetX": 120,
  "speechOffsetY": 70,
  "speechPaddingX": 60,
  "speechPaddingY": 70,
  "lineGap": 16,
  "speakerNameFontSize": 28,
  "inactiveCharacterOpacity": 0.5,
  "dialogueGlow": {
    "enabled": false,
    "color": "#ffffff",
    "blurPx": 12,
    "opacity": 0.8
  },
  "dialogueDropShadow": {
    "enabled": false,
    "color": "#000000",
    "blurPx": 6,
    "offsetX": 4,
    "offsetY": 4,
    "opacity": 0.7
  }
}
```

`boxOpacity` は内部的に 0-255 の値です。画面上の `帯の濃さ` は 0.0-1.0 で入力します。

`dialogueGlow` / `dialogueDropShadow` は **セリフ本文 (文字)** に掛ける光彩 / ドロップシャドウのカット単位設定です (話者名 / 装飾画像 / セリフ枠は対象外)。プロジェクト設定の `textDefaults.dialogueGlow` / `textDefaults.dialogueDropShadow` を上書きし、未指定なら既定値にフォールバックします。

### セリフ枠のブレンドモード

セリフ枠の **背景色 (`boxBackgroundColor`)** と **ボーダー色 (`boxBorderColor`)** は、それぞれの色の relative luminance (Rec. 709) から自動でブレンドモードが決まり、Three.js の `CustomBlending` で合成されます。明度 > 0.5 で **スクリーン**、それ以下で **乗算**。文字 (本文 / 話者名) / 装飾画像 は通常合成のままです。

ボーダーの不透明度は `boxOpacity` に連動するため、`帯の濃さ` を `0` にすると背景・ボーダー共に完全に no-op (= 何も合成しない) となります。

## テロップ

```jsonc
{
  "id": "telop_001",
  "startFrame": 28,
  "durationFrame": 48,
  "lane": 0,
  "text": "♪",
  "position": "bottom",
  "x": null,
  "y": null,
  "style": {
    "fontFamily": "yawarakadragon",
    "fontWeight": "regular",
    "fontSize": 64,
    "textColor": "#ffffff",
    "outlineWidth": 4,
    "outlineColor": "#000000",
    "letterSpacing": 0,
    "lineGap": 16,
    "align": "center",
    "charKerning": { "2": -120 }
  }
}
```

| 項目 | 説明 |
| --- | --- |
| `id` | テロップ ID |
| `startFrame` / `durationFrame` | シーン上の開始フレームと表示フレーム数 |
| `lane` | タイムライン上の段 (0 始まり)。同時刻に重ねる項目を別レーンに分けるための表示用インデックス。`soundEffects[]` / `videoLayers[]` も同名フィールドを持つ |
| `text` | テロップ本文 (改行可) |
| `position` | `top` / `bottom` / `center` / `custom` のいずれか。`custom` のときだけ `x` / `y` を見る |
| `x` / `y` | 任意座標 (px)。`position` が `custom` のときに有効。`null` のままなら定型位置のフォールバックが使われる |
| `style.align` | 文字揃え。`left` / `center` / `right` |
| `style.opacity` | テロップ全体の不透明度 (0〜1)。座布団・影・光彩・アウトラインを含めて 1 回だけ掛かる。キーが無ければ 1 (不透明) |
| `style.charKerning` | 個別字間。`{ "<文字間index>": <delta 1/1000em> }` の疎マップ。指定した位置の字間だけを詰める / 空ける。本文編集時はキー位置が自動シフトされる。一括スタイル反映の対象外 (本文ごとに位置が変わるため)。セリフ本文側 (`state.textStyle`) も同じ `charKerning` を持つ |
| `style.textSpans` | 部分書式。`[{ "start": 3, "end": 6, "scale": 1.5, "color": "#ff0000" }]` の配列。`start` / `end` は本文の文字 index (code point 単位・改行も 1 文字・`end` は含まない)。`scale` は `style.fontSize` への倍率 (0.1〜10、等倍は持たない)、`color` は `#rrggbb`。範囲は重ならず `start` 昇順。本文編集時は範囲が自動で追従する。一括スタイル反映の対象外。縦書きでは `color` のみ有効 |
| `style.lineGaps` | 行別行間。`{ "<行index>": <px> }` の疎マップで、キー `i` は「行 i と行 i+1 の間」(0 起点)。値は `style.lineSpacing` に加算される (−500〜500、0 は持たない)。改行の追加 / 削除でキーが自動シフトされる。一括スタイル反映の対象外 |
| `style.textPlate` | 座布団 (文字の裏に敷く矩形)。`{enabled, mode, lineWidthMode, marginX, marginY, offsetX, offsetY, fillColor, fillOpacity, borderColor, borderWidth, borderOpacity, radius}`。`mode` は `block` (全行を包む 1 枚) / `line` (行ごと・縦書きでは列ごと)、`lineWidthMode` は `mode=line` のときだけ効き `fit` (行の実寸) / `uniform` (最長行に揃える)。`marginX` / `marginY` は **文字の仮想ボディ** からの余白 px で負値可 (−500〜500)。`offsetX` / `offsetY` (−500〜500) は大きさを変えずに位置だけずらす補正で、書体ごとの ascent/descent の偏りで上下の余白が非対称に見えるときに使う。テキストの配置には影響しない (セリフ枠の `boxPadding*` との違い)。キーが無いテロップには生成されない (遅延生成) |
| `style.glow` / `style.dropShadow` | テロップ文字の光彩 / ドロップシャドウ (各 `{enabled, color, blurPx, opacity, intensity[, offsetX, offsetY]}`)。テロップ既定値 (`telopDefaults.glow` / `telopDefaults.dropShadow`) の上書き。`intensity` (1〜8, 既定 1, 2026-06 追加) はぼかしで薄くなった発光・影を濃くするスタック合成回数 |
| `style` | 書体・色・アウトライン・サイズ・文字揃え・行間・字間・光彩・ドロップシャドウ・座布団 |
| `linkedCutId` | 任意。設定時はその ID のカットに紐付き、カット並び替え / 複製 / 削除 / duration 変更に追従する。存在しない ID を指していたら正規化で `null` に倒される。`soundEffects[]` / `videoLayers[]` も同名のフィールドで同じ意味 |

テロップはカットに依存せず、シーン全体の任意の区間に置けます。タイムライン下のテロップ帯で開始・終了・スタイルを編集します (`s` / `e` キーで再生ヘッドにスナップ)。

## セリフのエクスポート / 取り込み

ヘッダーの `エクスポート` で、現在のシナリオから次の 2 つの YAML を `projects/<project_id>/export/<タイムスタンプ>-{serif,telop}.yaml` に書き出します。

- `serif.yaml`: カットごとのセリフ。フィールドは `index / speaker / voice / duration_sec / text`
- `telop.yaml`: テロップ。フィールドは `index / start_sec / duration_sec / text`

`speaker` はカット内の登場キャラインスタンス ID (`character_XXXX_n`) で、絵の再現のため YAML 上で書き換えないでください (キャラ配置・表情・XY・モーション・背景は `scenarios/main.json` 側にしか保存されません)。`voice` は `voicevox:四国めたん/ノーマル` / `voicepeak:Miyamai Moca/honwaka` のようなアプリ名 prefix 付きの完全形です。

セリフ YAML はそのまま **カット一括追加 → YAML から一括登録** に流し込めます。詳しくは [音声合成 (VOICEVOX / VOICEPEAK) を使う](../tutorials/voice-synthesis.md) を参照してください。
