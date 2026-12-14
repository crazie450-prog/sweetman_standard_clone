-- The invitation link is kept as its SHA-256, like a password-reset token. Links already sent keep
-- working: the API hashes the token it is given and looks that up.
UPDATE "Invitation" SET "token" = encode(sha256(convert_to("token", 'UTF8')), 'hex');
