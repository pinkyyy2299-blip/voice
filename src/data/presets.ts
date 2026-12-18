import type {
  BgmCategoryId,
  BuiltinBgmId,
  CharacterAgeGroup,
  CharacterGender,
  CharacterProfile,
  DialogueLine,
  GeminiVoiceId,
  LineEmotion,
  ScriptContextId,
  TtsModelId,
} from '../types';

export interface TtsModelOption {
  id: TtsModelId;
  label: string;
  hint: string;
}

export const TTS_MODEL_OPTIONS: TtsModelOption[] = [
  {
    id: 'auto',
    label: 'Tự động — Luân phiên 3 dòng Flash TTS (Free Tier tối ưu)',
    hint: 'Tự xoay vòng gemini-3.8-flash-tts, gemini-3.8-flash-lite-tts và gemini-2.5-flash-preview-tts (tổng 30 RPD / 9 RPM mỗi Project)',
  },
  {
    id: 'gemini-3.8-flash-tts',
    label: 'gemini-3.8-flash-tts (Flash 3.8)',
    hint: 'Dòng 3.8 Flash TTS chuẩn (3 RPM, 10 RPD Free Tier)',
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    label: 'gemini-3.8-flash-lite-tts (Flash Lite 3.8)',
    hint: 'Nhẹ, nhanh cho câu cảm thán ngắn (3 RPM, 10 RPD Free Tier)',
  },
  {
    id: 'gemini-2.5-flash-preview-tts',
    label: 'gemini-2.5-flash-preview-tts (Flash 2.5)',
    hint: 'Ổn định, dùng song song & dự phòng tốc độ cao (3 RPM, 10 RPD Free Tier)',
  },
  {
    id: 'gemini-2.5-pro-preview-tts',
    label: 'gemini-2.5-pro-preview-tts (Pro · BYOK trả phí)',
    hint: 'Ngữ điệu Khmer giàu sắc thái nhất (chỉ dành cho API Key gói trả phí, Free Tier = 0)',
  },
];

export interface ContextOption {
  id: ScriptContextId;
  label: string;
  description: string;
  pronounHint: string;
}

export const SCRIPT_CONTEXTS: ContextOption[] = [
  {
    id: 'daily_family',
    label: 'Đời thường / Gia đình',
    description: 'Ấm áp, thân tình trong nhà hoặc hàng xóm',
    pronounHint: 'បង/អូន, ពូ/មីង, លោកតា/លោកយាយ, ប៉ា/ម៉ាក់',
  },
  {
    id: 'market_sales',
    label: 'Chợ / Bán hàng',
    description: 'Nhanh nhẹn, vui vẻ, mời chào gần gũi kiểu chợ Campuchia',
    pronounHint: 'បង/អូន, មីង/ពូ, អតិថិជន thân mật',
  },
  {
    id: 'close_friends',
    label: 'Bạn bè thân thiết',
    description: 'Thoải mái, trêu đùa tự nhiên, nhiều từ đệm khẩu ngữ',
    pronounHint: 'គ្នា/ឯង, អញ/ឯង hoặc ខ្ញុំ/ឯង, សម្លាញ់',
  },
  {
    id: 'folktale',
    label: 'Kể chuyện dân gian',
    description: 'Truyền cảm, nhịp điệu kể chuyện giàu hình ảnh',
    pronounHint: 'អ្នកនិទាន + nhân vật cổ tích Campuchia',
  },
  {
    id: 'friendly_review',
    label: 'Review / Quảng cáo gần gũi',
    description: 'Chia sẻ chân thật, bắt tai cho TikTok, Facebook, YouTube',
    pronounHint: 'បងប្អូន, អ្នកទាំងអស់គ្នា, ខ្ញុំ/អូន',
  },
];

export interface VoiceOptionMeta {
  id: GeminiVoiceId;
  label: string;
  genderCode: 'male' | 'female';
  suggestedGender: CharacterGender;
  ageRangeLabel: string;
  character: string;
  timbre: string;
}

export const GEMINI_VOICES: VoiceOptionMeta[] = [
  // Nhóm Giọng Nam (male)
  {
    id: 'Puck',
    label: 'Puck',
    genderCode: 'male',
    suggestedGender: 'Nam',
    ageRangeLabel: '5–28 tuổi',
    character: 'Trẻ, sáng, năng động',
    timbre: 'Sáng, năng động, thân thiện — hợp bạn bè, cháu trai, review sôi nổi',
  },
  {
    id: 'Fenrir',
    label: 'Fenrir',
    genderCode: 'male',
    suggestedGender: 'Nam',
    ageRangeLabel: '25–45 tuổi',
    character: 'Rõ ràng, dứt khoát',
    timbre: 'Thanh niên – trưởng thành, rõ chữ, dứt khoát — hợp vai anh, tư vấn, giải thích',
  },
  {
    id: 'Charon',
    label: 'Charon',
    genderCode: 'male',
    suggestedGender: 'Nam',
    ageRangeLabel: '40–65 tuổi',
    character: 'Trầm ấm, điềm đạm',
    timbre: 'Trung niên – lớn tuổi, trầm ấm, điềm đạm — hợp chú, bác, cha, kể chuyện từng trải',
  },
  {
    id: 'Orus',
    label: 'Orus',
    genderCode: 'male',
    suggestedGender: 'Nam',
    ageRangeLabel: '50+ tuổi',
    character: 'Sâu, chững chạc, uy tín',
    timbre: 'Lớn tuổi / bề trên, giọng sâu, chững chạc — hợp ông, bác sĩ, chuyên gia',
  },
  // Nhóm Giọng Nữ (female)
  {
    id: 'Leda',
    label: 'Leda',
    genderCode: 'female',
    suggestedGender: 'Nữ',
    ageRangeLabel: '5–25 tuổi',
    character: 'Mềm, ngọt ngào, dễ thương',
    timbre: 'Trẻ / thiếu niên, mềm ngọt, dễ thương — hợp cháu gái, em gái, khách hàng trẻ',
  },
  {
    id: 'Zephyr',
    label: 'Zephyr',
    genderCode: 'female',
    suggestedGender: 'Nữ',
    ageRangeLabel: '18–32 tuổi',
    character: 'Tươi sáng, nhanh nhẹn, niềm nở',
    timbre: 'Nữ trẻ tươi sáng, niềm nở — hợp cô bán hàng, nhân viên tư vấn, review năng lượng',
  },
  {
    id: 'Kore',
    label: 'Kore',
    genderCode: 'female',
    suggestedGender: 'Nữ',
    ageRangeLabel: '28–48 tuổi',
    character: 'Rõ nét, đĩnh đạc, tin cậy',
    timbre: 'Trưởng thành, rõ nét, đĩnh đạc — hợp vai chị, cô giáo, người hướng dẫn',
  },
  {
    id: 'Aoede',
    label: 'Aoede',
    genderCode: 'female',
    suggestedGender: 'Nữ',
    ageRangeLabel: '45+ tuổi',
    character: 'Ấm áp, truyền cảm, dịu dàng',
    timbre: 'Trung niên – lớn tuổi, ấm áp, dịu dàng — hợp cô, dì, mẹ, bà',
  },
];

export const AGE_GROUPS: CharacterAgeGroup[] = [
  'Trẻ em',
  'Thanh niên',
  'Trung niên',
  'Lớn tuổi',
];

export interface AgeGroupOptionMeta {
  value: CharacterAgeGroup;
  code: 'child' | 'young' | 'middle' | 'elder';
  label: string;
  defaultAgeRange: string;
}

export const AGE_GROUP_OPTIONS: AgeGroupOptionMeta[] = [
  { value: 'Trẻ em', code: 'child', label: 'Trẻ em 5–14', defaultAgeRange: '8–12 tuổi' },
  { value: 'Thanh niên', code: 'young', label: 'Trẻ 15–30', defaultAgeRange: '22–28 tuổi' },
  { value: 'Trung niên', code: 'middle', label: 'Trung niên 31–55', defaultAgeRange: '38–48 tuổi' },
  { value: 'Lớn tuổi', code: 'elder', label: 'Lớn tuổi 56+', defaultAgeRange: '58–68 tuổi' },
];

export const LINE_EMOTIONS: LineEmotion[] = [
  'Tự nhiên',
  'Vui vẻ',
  'Thân thiện',
  'Ngạc nhiên',
  'Trầm lắng',
  'Cười nhẹ',
  'Hào hứng',
  'Ấm áp',
  'Hài hước',
];

export interface BgmCategoryMeta {
  id: BgmCategoryId;
  label: string;
  badge: string;
}

export const BUILTIN_BGM_CATEGORIES: BgmCategoryMeta[] = [
  {
    id: 'trending_sales',
    label: 'Bán hàng & Chốt đơn',
    badge: 'Trending',
  },
  {
    id: 'product_review',
    label: 'Review Sản phẩm & Thương hiệu',
    badge: 'Review',
  },
  {
    id: 'story_lifestyle',
    label: 'Kể chuyện & Đời sống',
    badge: 'Đời sống',
  },
];

export interface BuiltinBgmMeta {
  id: BuiltinBgmId;
  category?: BgmCategoryId;
  name: string;
  mood: string;
  bpm?: number;
  durationLabel: string;
}

export const BUILTIN_BGM_LIST: BuiltinBgmMeta[] = [
  {
    id: 'none',
    name: 'Không nhạc nền (Chỉ thêm khi chọn)',
    mood: 'Mặc định tắt nhạc nền — chỉ trộn khi bạn chủ động chọn bài hoặc tải lên',
    durationLabel: '—',
  },
  // Nhóm 1: Bán hàng & Chốt đơn (Trending)
  {
    id: 'tiktok_unboxing_pop',
    category: 'trending_sales',
    name: 'TikTok Unboxing Bắt Tai',
    mood: 'Pop-pluck bắt nhịp nhanh, hợp đập hộp & review ngắn',
    bpm: 118,
    durationLabel: '118 BPM · Stereo',
  },
  {
    id: 'flash_sale_energy',
    category: 'trending_sales',
    name: 'Chốt Đơn Flash Sale Sôi Động',
    mood: 'Beat sôi động dồn nhịp, tăng tỷ lệ chốt đơn',
    bpm: 124,
    durationLabel: '124 BPM · Stereo',
  },
  {
    id: 'viral_fast_hook',
    category: 'trending_sales',
    name: 'Trend Biến Hình & Hook 3 Giây',
    mood: 'Hook bắt tai 3 giây đầu, hợp TikTok/Reels',
    bpm: 120,
    durationLabel: '120 BPM · Stereo',
  },
  // Nhóm 2: Review Sản phẩm & Thương hiệu
  {
    id: 'skincare_aesthetic_lofi',
    category: 'product_review',
    name: 'Mỹ Phẩm & Skincare Chill Aesthetic',
    mood: 'Rhodes Lo-fi mượt mà, dịu nhẹ tôn giọng đọc',
    bpm: 92,
    durationLabel: '92 BPM · Stereo',
  },
  {
    id: 'tech_gadget_clean',
    category: 'product_review',
    name: 'Review Công Nghệ & Thiết Bị Hiện Đại',
    mood: 'Synth tối giản sắc nét, chuyên nghiệp & tin cậy',
    bpm: 112,
    durationLabel: '112 BPM · Stereo',
  },
  {
    id: 'food_lifestyle_funk',
    category: 'product_review',
    name: 'Review Đồ Ăn & Vlog Vui Nhộn',
    mood: 'Funk-pop rộn ràng, hợp ẩm thực & vlog đời sống',
    bpm: 115,
    durationLabel: '115 BPM · Stereo',
  },
  {
    id: 'luxury_fashion_lounge',
    category: 'product_review',
    name: 'Thời Trang & Hàng Cao Cấp Sang Trọng',
    mood: 'Deep lounge tinh tế, hợp thời trang & phụ kiện',
    bpm: 106,
    durationLabel: '106 BPM · Stereo',
  },
  {
    id: 'cozy_home_acoustic',
    category: 'product_review',
    name: 'Gia Dụng & Mẹ Bé Ấm Áp',
    mood: 'Acoustic mộc mạc gần gũi, tạo cảm giác an tâm',
    bpm: 104,
    durationLabel: '104 BPM · Stereo',
  },
  // Nhóm 3: Kể chuyện & Đời sống (tương thích ngược)
  {
    id: 'warm_rhodes_story',
    category: 'story_lifestyle',
    name: 'Êm Dịu Tâm Sự & Kể Chuyện',
    mood: 'Rhodes ngũ cung ấm áp, hợp tâm sự & đời thường',
    bpm: 82,
    durationLabel: '82 BPM · Stereo',
  },
  {
    id: 'cinematic_trust',
    category: 'story_lifestyle',
    name: 'Giới Thiệu Thương Hiệu Chuyên Nghiệp',
    mood: 'Pad rộng truyền cảm hứng, hợp giới thiệu doanh nghiệp',
    bpm: 96,
    durationLabel: '96 BPM · Stereo',
  },
];

const LEGACY_BGM_MAP: Record<string, BuiltinBgmId> = {
  bgm_khmer_lofi: 'warm_rhodes_story',
  bgm_gentle_rain: 'warm_rhodes_story',
  bgm_countryside_wind: 'warm_rhodes_story',
  bgm_upbeat_market: 'food_lifestyle_funk',
};

const VALID_BUILTIN_BGM_IDS = new Set<string>(BUILTIN_BGM_LIST.map((b) => b.id));

/**
 * Seamlessly maps legacy BGM IDs saved in old localStorage / IndexedDB takes to their new upgraded counterparts.
 * Custom uploaded BGM IDs (`custom_bgm_*`) are preserved untouched.
 * Empty, undefined, 'none', or unrecognized IDs strictly return 'none' (never auto-adding background music).
 */
export function normalizeLegacyBgmId(rawId: string | undefined): string {
  const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
  if (!trimmed || trimmed === 'none') return 'none';
  if (trimmed in LEGACY_BGM_MAP) return LEGACY_BGM_MAP[trimmed];
  if (trimmed.startsWith('custom_bgm_')) return trimmed;
  if (VALID_BUILTIN_BGM_IDS.has(trimmed)) return trimmed;
  return 'none';
}

export interface SampleIdeaPreset {
  id: string;
  title: string;
  voiceMode: 'single' | 'dual';
  context: ScriptContextId;
  vietnameseScript: string;
}

export const SAMPLE_IDEAS: SampleIdeaPreset[] = [
  {
    id: 'idea_coffee',
    title: 'Quán cà phê sáng Phnom Penh',
    voiceMode: 'dual',
    context: 'daily_family',
    vietnameseScript:
      'Anh Dara ghé quán cà phê quen buổi sáng, chào em Sreyneang rồi hỏi hôm nay có cà phê sữa đá không. Sreyneang cười bảo có liền anh ơi, còn hỏi anh có ăn thêm bánh mì ốp la không vì mới ra lò nóng hổi. Anh Dara ngạc nhiên khen thơm quá rồi gọi thêm một phần luôn.',
  },
  {
    id: 'idea_market',
    title: 'Trả giá xoài chín ở chợ',
    voiceMode: 'dual',
    context: 'market_sales',
    vietnameseScript:
      'Cô chủ quán mời khách nữ mua xoài Keo Romeat chín cây rất ngọt. Khách hỏi một ký bao nhiêu tiền rồi nhẹ nhàng xin bớt chút đỉnh vì mua luôn 3 ký cho cả nhà. Cô chủ cười vui vẻ đồng ý bớt và tặng thêm một trái nhỏ ăn thử.',
  },
  {
    id: 'idea_grandpa',
    title: 'Ông cháu trò chuyện cuối tuần',
    voiceMode: 'dual',
    context: 'daily_family',
    vietnameseScript:
      'Cháu trai về quê thăm ông ngoại, hỏi thăm sức khỏe của ông và khoe vừa mua bánh thốt nốt ông thích. Ông ngoại cười hiền bảo cháu về chơi là ông vui rồi, dặn cháu ở lại ăn cơm chiều với cá kho và canh chua.',
  },
  {
    id: 'idea_solo_review',
    title: 'Review quán hủ tiếu Nam Vang',
    voiceMode: 'single',
    context: 'friendly_review',
    vietnameseScript:
      'Chào cả nhà nha! Hôm nay mình dẫn mọi người ghé một quán hủ tiếu Nam Vang cực kỳ ngon ở góc phố quen. Nước lèo ở đây ninh xương ngọt thanh, thơm lừng mùi tỏi phi, thịt mềm mà sợi hủ tiếu dai vừa tới luôn. Cuối tuần rảnh rỗi mọi người nhớ ghé ăn thử một tô đảm bảo ghiền ngay!',
  },
  {
    id: 'idea_solo_folktale',
    title: 'Kể chuyện chú thỏ thông minh',
    voiceMode: 'single',
    context: 'folktale',
    vietnameseScript:
      'Ngày xửa ngày xưa, ở bìa rừng xanh mát của xứ sở chùa tháp có một chú thỏ nhỏ rất nhanh trí và tốt bụng. Một buổi chiều nắng dịu, khi đi dạo gần bờ suối, chú thỏ nghe thấy tiếng gọi cầu cứu khe khẽ từ bụi tre ven đường và liền nghĩ ra cách giúp đỡ bạn mình.',
  },
  {
    id: 'idea_solo_morning',
    title: 'Tâm sự sáng sớm đi chợ quê',
    voiceMode: 'single',
    context: 'daily_family',
    vietnameseScript:
      'Sáng nay trời mát mẻ dễ chịu quá mọi người ơi. Đi một vòng chợ quê sớm nghe tiếng cười nói rộn ràng, mua bó rau tươi với vài trái xoài chín vàng đem về nấu bữa cơm ấm cúng cho cả nhà là thấy lòng nhẹ nhàng hẳn ra luôn đó.',
  },
];

export const INITIAL_CHARACTERS: CharacterProfile[] = [
  {
    id: 'char_dara',
    name: 'Bong Dara',
    voiceId: 'Fenrir',
    gender: 'Nam',
    ageGroup: 'Thanh niên',
    ageRange: '26–32 tuổi',
    socialRole: 'Anh khách quen',
    relationship: 'Anh khách quen (bề trên thân mật) trò chuyện với Em gái bán quán (lễ phép)',
    toneStyle: 'Rõ ràng, ấm áp, gần gũi, nhịp tự nhiên',
    analysisReason: 'Xưng hô "anh" với em gái bán quán và dùng lối hỏi thân mật buổi sáng.',
    ttsActingPrompt:
      'Đọc bằng giọng nam khoảng 26–32 tuổi, vai Anh khách quen, rõ ràng, ấm áp, gần gũi, nhịp tự nhiên và tự nhiên',
    defaultTone: 'Rõ ràng, ấm áp, gần gũi',
    actingDirection: 'Giọng anh trai miền phố thân thiện, nói tự nhiên thoải mái',
    previewGreetingKhmer: 'សួស្តីបងប្អូនទាំងអស់គ្នា ថ្ងៃនេះសុខសប្បាយអត់ហ្នឹង?',
    previewGreetingVi: 'Chào anh chị em cả nhà, hôm nay mọi người khỏe không nè?',
  },
  {
    id: 'char_sreyneang',
    name: 'Oun Sreyneang',
    voiceId: 'Zephyr',
    gender: 'Nữ',
    ageGroup: 'Thanh niên',
    ageRange: '20–26 tuổi',
    socialRole: 'Em gái bán quán',
    relationship: 'Anh khách quen (bề trên thân mật) trò chuyện với Em gái bán quán (lễ phép)',
    toneStyle: 'Tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa',
    analysisReason: 'Vai nhân viên quán cà phê trẻ, dùng từ lịch sự "ចាស៎" và xưng "អូន" gọi "បង".',
    ttsActingPrompt:
      'Đọc bằng giọng nữ khoảng 20–26 tuổi, vai Em gái bán quán, tươi sáng, lễ phép, niềm nở, nhịp nhanh vừa và tự nhiên',
    defaultTone: 'Tươi sáng, lễ phép, niềm nở',
    actingDirection: 'Giọng em gái bán quán lễ phép, tươi tắn, cười nhẹ cuối câu',
    previewGreetingKhmer: 'ចាស៎ សួស្តីបង! ថ្ងៃនេះចង់ញ៉ាំអីដែរហ្នឹងបង?',
    previewGreetingVi: 'Dạ chào anh! Hôm nay anh muốn dùng món gì nè anh?',
  },
];

export const INITIAL_LINES: DialogueLine[] = [
  {
    id: 'line_1',
    characterId: 'char_dara',
    characterName: 'Bong Dara',
    khmerText: 'អរុណសួស្តីអូនស្រីនាង! ថ្ងៃនេះមានកាហ្វេទឹកដោះគោទឹកកកអត់ហ្នឹង?',
    vietnameseMeaning: 'Chào buổi sáng em Sreyneang! Hôm nay có cà phê sữa đá không em nè?',
    emotion: 'Thân thiện',
    actingNote: 'Nhấn nhẹ thân mật, nhịp tự nhiên buổi sáng',
  },
  {
    id: 'line_2',
    characterId: 'char_sreyneang',
    characterName: 'Oun Sreyneang',
    khmerText: 'ចាស៎ មានតើបង! ចាំមួយភ្លែតណា អូនឆុងឲ្យឆ្ងាញ់ពិសេសហ្មង។ ហើយបងញ៉ាំនំប៉័ងប៉ាតេថែមអត់ ទើបតែដុតក្ដៅៗហ្នឹង!',
    vietnameseMeaning: 'Dạ có chứ anh! Chờ một chút nha, em pha cho anh ngon đặc biệt luôn. Mà anh ăn thêm bánh mì patê không, mới nướng nóng hổi nè!',
    emotion: 'Vui vẻ',
    actingNote: 'Niềm nở, hồ hởi giới thiệu bánh mới nướng',
  },
  {
    id: 'line_3',
    characterId: 'char_dara',
    characterName: 'Bong Dara',
    khmerText: 'អូហូ! ឈ្ងុយមែនទែនហ្នឹងអូន! អញ្ចឹងយកនំប៉័ងមួយដើមថែមទៅណា អរគុណច្រើន!',
    vietnameseMeaning: 'Ồ! Thơm thật sự luôn đó em! Vậy lấy thêm cho anh một ổ bánh mì đi nha, cảm ơn nhiều nhé!',
    emotion: 'Ngạc nhiên',
    actingNote: 'Ngạc nhiên thích thú, kết câu vui vẻ thoải mái',
  },
];
