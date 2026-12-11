-- FACE-02: what a punch selfie was compared with. PROFILE = the enrolled face;
-- CHECK_IN = no enrolled face, so a check-out / break selfie was compared with that day's check-in selfie.
ALTER TABLE punches ADD COLUMN face_reference VARCHAR(10);
ALTER TABLE punches ADD CONSTRAINT punches_face_reference_check CHECK (face_reference IN ('PROFILE', 'CHECK_IN'));
