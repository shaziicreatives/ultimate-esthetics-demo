-- WhatsApp-originated requests share the existing appointments table.
ALTER TABLE appointments ADD COLUMN booking_channel TEXT NOT NULL DEFAULT 'website' CHECK (booking_channel IN ('website', 'whatsapp', 'manual'));
ALTER TABLE appointments ADD COLUMN external_booking_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_appointments_external_booking_id ON appointments(external_booking_id) WHERE external_booking_id IS NOT NULL;
