/**
 * Pure email validation and disposable/temporary-email blocking helpers
 * used during account registration to prevent fake-email and free-trial abuse.
 */

export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  // 10-minute & temp mail
  '10minutemail.com',
  '10minutemail.net',
  '10minutemail.org',
  '10minutemail.co.uk',
  'tempmail.com',
  'tempmail.net',
  'tempmail.org',
  'temp-mail.org',
  'temp-mail.io',
  'temp-mail.com',
  'temp-mail.ru',
  'tmpmail.org',
  'tmpmail.net',
  'tmail.ws',
  'mail-temp.com',
  'mytemp.email',
  'tempr.email',
  'tempinbox.com',
  'temporaryemail.net',
  'temporaryinbox.com',
  // Guerrilla / Sharklasers family
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.biz',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamailblock.com',
  'sharklasers.com',
  'pokemail.net',
  'spam4.me',
  'grr.la',
  // YOPmail / Mailinator / Mohmal / Nada
  'mailinator.com',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'mohmal.com',
  'getnada.com',
  'nada.email',
  'maildrop.cc',
  // Trash / Discard / Throwaway / Burner
  'trashmail.com',
  'trashmail.net',
  'trashmail.org',
  'trashmail.me',
  'trash2009.com',
  'dispostable.com',
  'throwawaymail.com',
  'fakeinbox.com',
  'mailnesia.com',
  'mintemail.com',
  'emailondeck.com',
  'dropmail.me',
  'moakt.com',
  'moakt.cc',
  'moakt.ws',
  'mailcatch.com',
  'discard.email',
  'burnermail.io',
  // Aliasing / relay / modern temp services
  '33mail.com',
  'anonaddy.com',
  'simplelogin.co',
  'inboxbear.com',
  'crazymailing.com',
  'internxt.com',
  'linshi-email.com',
  'bccto.me',
  'chacuo.net',
  'mail.tm',
  'mail.gw',
  'emailfake.com',
  'generator.email',
  'inboxkitten.com',
  'luxusmail.org',
  'mailsac.com',
  // Legacy disposable providers
  'harakirimail.com',
  'jetable.org',
  'mailexpire.com',
  'mailmoat.com',
  'meltmail.com',
  'mt2015.com',
  'nobulk.com',
  'nowmymail.com',
  'owlpic.com',
  'putthisinyourspamdatabase.com',
  'quickinbox.com',
  'rcpt.at',
  'recode.me',
  'rmqkr.net',
  'safe-mail.net',
  'selfdestructingmail.com',
  'sendspamhere.com',
  'skeefmail.com',
  'slopsbox.com',
  'spambox.us',
  'spamcero.com',
  'spamex.com',
  'spamfree24.org',
  'spamgourmet.com',
  'spamherelots.com',
  'spamhole.com',
  'spaml.com',
  'spammotel.com',
  'spamtroll.net',
  'thankyou2010.com',
  'thisisnotmyrealemail.com',
  'wegwerfmail.de',
  'wh4f.org',
  'zippymail.info',
]);

const RESERVED_TEST_DOMAINS: ReadonlySet<string> = new Set([
  'example.com',
  'example.org',
  'test.com',
  'localhost',
]);

const RESERVED_TEST_TLDS: ReadonlySet<string> = new Set(['local', 'invalid']);

const LOCAL_PART_REGEX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const DOMAIN_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_REGEX = /^[a-z]{2,24}$/;

export type RegistrationEmailFailureReason =
  | 'empty'
  | 'invalid_format'
  | 'reserved_domain'
  | 'disposable';

export type RegistrationEmailValidationResult =
  | { valid: true; normalized: string }
  | {
      valid: false;
      normalized: string;
      reason: RegistrationEmailFailureReason;
      error: string;
    };

function matchesDomainOrSubdomain(domain: string, blocklist: ReadonlySet<string>): boolean {
  if (blocklist.has(domain)) return true;
  const parts = domain.split('.');
  for (let i = 1; i <= parts.length - 2; i += 1) {
    const candidate = parts.slice(i).join('.');
    if (blocklist.has(candidate)) return true;
  }
  return false;
}

/**
 * Checks whether a domain (or any parent root domain of a subdomain) belongs to
 * the disposable/temporary email blocklist.
 */
export function isDisposableEmailDomain(rawDomain: string): boolean {
  const domain = rawDomain.trim().toLowerCase();
  if (!domain) return false;
  return matchesDomainOrSubdomain(domain, DISPOSABLE_EMAIL_DOMAINS);
}

/**
 * Strictly validates an email address for new account registration:
 * - Valid local part, no whitespace, single `@`, dot-separated domain labels, 2–24 letter TLD.
 * - Blocks reserved/test domains (`example.com`, `example.org`, `test.com`, `localhost`, `*.local`, `*.invalid`).
 * - Blocks known disposable / 10-minute email domains and their subdomains.
 */
export function validateRegistrationEmail(rawEmail: string): RegistrationEmailValidationResult {
  const normalized = (typeof rawEmail === 'string' ? rawEmail : '').trim().toLowerCase();

  if (!normalized) {
    return {
      valid: false,
      normalized,
      reason: 'empty',
      error: 'Vui lòng nhập địa chỉ Email.',
    };
  }

  if (normalized.length > 254 || /\s/.test(normalized)) {
    return {
      valid: false,
      normalized,
      reason: 'invalid_format',
      error: 'Định dạng Email không hợp lệ (không chứa khoảng trắng, ví dụ: ten@gmail.com).',
    };
  }

  const atIndex = normalized.indexOf('@');
  const lastAtIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0 || atIndex !== lastAtIndex || atIndex === normalized.length - 1) {
    return {
      valid: false,
      normalized,
      reason: 'invalid_format',
      error: 'Định dạng Email không hợp lệ (ví dụ: ten@gmail.com).',
    };
  }

  const localPart = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);

  if (
    localPart.length > 64 ||
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    localPart.includes('..') ||
    !LOCAL_PART_REGEX.test(localPart)
  ) {
    return {
      valid: false,
      normalized,
      reason: 'invalid_format',
      error: 'Phần tên Email trước ký tự @ không hợp lệ.',
    };
  }

  if (domain === 'localhost') {
    return {
      valid: false,
      normalized,
      reason: 'reserved_domain',
      error: 'Không hỗ trợ đăng ký bằng tên miền thử nghiệm hoặc nội bộ. Vui lòng dùng email thật.',
    };
  }

  if (
    domain.length > 253 ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.includes('..') ||
    !domain.includes('.')
  ) {
    return {
      valid: false,
      normalized,
      reason: 'invalid_format',
      error: 'Tên miền Email không hợp lệ (ví dụ: gmail.com, outlook.com).',
    };
  }

  const labels = domain.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (!TLD_REGEX.test(tld) || labels.some((label) => !DOMAIN_LABEL_REGEX.test(label))) {
    return {
      valid: false,
      normalized,
      reason: 'invalid_format',
      error: 'Tên miền Email không hợp lệ (phần mở rộng phải gồm 2–24 chữ cái).',
    };
  }

  if (RESERVED_TEST_TLDS.has(tld) || matchesDomainOrSubdomain(domain, RESERVED_TEST_DOMAINS)) {
    return {
      valid: false,
      normalized,
      reason: 'reserved_domain',
      error: 'Không hỗ trợ đăng ký bằng tên miền thử nghiệm hoặc nội bộ. Vui lòng dùng email thật.',
    };
  }

  if (isDisposableEmailDomain(domain)) {
    return {
      valid: false,
      normalized,
      reason: 'disposable',
      error:
        'Không hỗ trợ đăng ký bằng email tạm / email 10 phút. Vui lòng dùng Gmail, Outlook hoặc email chính chủ để xác minh tài khoản.',
    };
  }

  return { valid: true, normalized };
}
