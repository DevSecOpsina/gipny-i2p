//! A password-authorized PIN ticket for the current device boot. The reusable
//! PIN derivation is sealed with the vault master key outside portable profile data. A ticket needs the
//! independent device credential and the correct boot identifier.
use super::*;


const FILE: &str = "quick-pin.bin";
const ENROLLMENT: &str = "quick-pin.enrollment";
const TRIES: u8 = 5;
const INNER_LEN: usize = 1 + 32 + 24 + 48;
const TICKET_LEN: usize = 24 + INNER_LEN + 16;

pub fn valid_quick_pin(pin: &str) -> bool {
    (6..=12).contains(&pin.len()) && pin.bytes().all(|b| b.is_ascii_digit())
}

impl Vault {
    fn pin_device_key(&self, boot: &[u8; 32]) -> Result<(Header, Zeroizing<[u8; 32]>)> {
        let device = DeviceBind::load(&self.dir)?;
        let header = read_vault(&self.path, &device)?;
        let hk = Hkdf::<Sha256>::new(Some(&header.salt_primary), &device[..]);
        let mut key = Zeroizing::new([0; 32]);
        hk.expand_multi_info(&[b"gipny/quick-pin/ticket/v1", boot], &mut key[..])
            .map_err(|_| SecurityError::Crypto)?;
        Ok((header, key))
    }

    fn read_pin_record<const N: usize>(&self, name: &str, key: &[u8; 32]) -> Result<Zeroizing<Vec<u8>>> {
        let mut raw = [0; N];
        let mut file = File::open(self.dir.join(name))?;
        file.read_exact(&mut raw)?;
        if file.read(&mut [0])? != 0 { return Err(SecurityError::Integrity); }
        open_vault_seal(key, raw[..24].try_into().unwrap(), &raw[24..])
    }

    fn write_pin_record(&self, name: &str, key: &[u8; 32], bytes: &[u8]) -> Result<()> {
        let nonce = random24();
        let encrypted = seal(key, &nonce, bytes)?;
        let mut temp = tempfile::Builder::new().prefix(".quick-pin-").tempfile_in(&self.dir)?;
        temp.write_all(&nonce)?;
        temp.write_all(&encrypted)?;
        temp.as_file().sync_all()?;
        temp.persist(self.dir.join(name)).map_err(|e| e.error)?;
        #[cfg(unix)]
        File::open(&self.dir)?.sync_all()?;
        Ok(())
    }

    pub fn clear_pin_ticket(&self) -> Result<()> {
        match fs::remove_file(self.dir.join(FILE)) {
            Ok(()) => {
                #[cfg(unix)]
                File::open(&self.dir)?.sync_all()?;
                Ok(())
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn pin_available(&self, boot: &[u8; 32]) -> bool {
        if !self.dir.join(FILE).is_file() { return false; }
        self.pin_device_key(boot).and_then(|(_, key)| self.read_pin_record::<TICKET_LEN>(FILE, &key))
            .is_ok_and(|ticket| ticket.len() == INNER_LEN && ticket[0] > 0)
    }

    /// Called only after primary-password authentication. Opening with a PIN
    /// or the decoy password cannot replenish a depleted ticket.
    pub fn arm_quick_pin(&self, master: &MasterKey, boot: &[u8; 32], new_pin: Option<&str>) -> Result<()> {
        let _guard = self.operation.lock().map_err(|_| SecurityError::State)?;
        if new_pin.is_none() && !self.dir.join(ENROLLMENT).try_exists()? { return Ok(()); }
        let device = DeviceBind::load(&self.dir)?;
        let (header, key) = self.pin_device_key(boot)?;
        let mut enrollment_key = Zeroizing::new([0; 32]);
        Hkdf::<Sha256>::new(None, &master.expose()?[..])
            .expand(b"gipny/quick-pin/enrollment/v1", &mut enrollment_key[..])
            .map_err(|_| SecurityError::Crypto)?;
        let enrollment = if let Some(pin) = new_pin {
            if !valid_quick_pin(pin) { return Err(SecurityError::InvalidPassphrase); }
            let salt = random32();
            let derived = derive_kek(pin, &salt, &header.argon, &device)?;
            let mut entry = Zeroizing::new(Vec::with_capacity(64));
            entry.extend_from_slice(&salt);
            entry.extend_from_slice(&derived[..]);
            self.write_pin_record(ENROLLMENT, &enrollment_key, &entry)?;
            entry
        } else {
            self.read_pin_record::<104>(ENROLLMENT, &enrollment_key)?
        };
        let nonce = random24();
        let cipher = seal(enrollment[32..].try_into().unwrap(), &nonce, &master.expose()?[..])?;
        let mut ticket = Zeroizing::new(Vec::with_capacity(INNER_LEN));
        ticket.push(TRIES);
        ticket.extend_from_slice(&enrollment[..32]);
        ticket.extend_from_slice(&nonce);
        ticket.extend_from_slice(&cipher);
        self.write_pin_record(FILE, &key, &ticket)
    }

    pub fn unlock_quick_pin(&self, boot: &[u8; 32], pin: &str) -> Result<MasterKey> {
        if !valid_quick_pin(pin) { return Err(SecurityError::InvalidPassphrase); }
        let _guard = self.operation.lock().map_err(|_| SecurityError::State)?;
        let (header, key) = self.pin_device_key(boot)?;
        let mut ticket = self.read_pin_record::<TICKET_LEN>(FILE, &key).map_err(|_| SecurityError::InvalidPassphrase)?;
        if ticket.len() != INNER_LEN || ticket[0] == 0 { return Err(SecurityError::InvalidPassphrase); }
        // Charge before the KDF so process termination cannot undo an attempt.
        ticket[0] -= 1;
        self.write_pin_record(FILE, &key, &ticket)?;
        let device = DeviceBind::load(&self.dir)?;
        let pin_key = derive_kek(pin, ticket[1..33].try_into().unwrap(), &header.argon, &device)?;
        let mk = open_vault_seal(&pin_key, ticket[33..57].try_into().unwrap(), &ticket[57..])
            .map_err(|_| SecurityError::InvalidPassphrase)?;
        let master = MasterKey::from_slice(&mk)?;
        ticket[0] = TRIES;
        self.write_pin_record(FILE, &key, &ticket)?;
        Ok(master)
    }
}
