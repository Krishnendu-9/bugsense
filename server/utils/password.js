import { body } from 'express-validator';

// bcrypt reads only the first 72 bytes of a password, and the limit is in
// bytes, not characters: an accented letter takes two bytes in UTF-8 and an
// emoji four. A password past it would be cut short silently, so it would
// match any other with the same first 72 bytes. It is refused instead.
export const MAX_PASSWORD_BYTES = 72;
export const MIN_PASSWORD_CHARS = 8;

export const passwordTooLongMessage = (label) =>
  `${label} is too long: at most ${MAX_PASSWORD_BYTES} bytes, which is fewer than ${MAX_PASSWORD_BYTES} characters if it uses accented letters, other scripts or emoji`;

export const fitsBcrypt = (password) => Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_BYTES;

/**
 * The validation chain for a password being set (sign-up or change): a
 * string of at least 8 characters that fits bcrypt's 72 bytes.
 */
export const newPasswordRule = (field, label) =>
  body(field)
    .isString()
    .withMessage(`${label} is required`)
    .bail()
    .isLength({ min: MIN_PASSWORD_CHARS })
    .withMessage(`${label} must be at least ${MIN_PASSWORD_CHARS} characters`)
    .bail()
    .custom(fitsBcrypt)
    .withMessage(passwordTooLongMessage(label));
