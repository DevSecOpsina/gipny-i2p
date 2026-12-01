use std::ops::Range;

pub(crate) const SIZE: usize = 16 * 1024;
pub(crate) const MAX_DATA: usize = SIZE - 2;

pub(crate) fn encode(data: &[u8]) -> Result<Vec<u8>, getrandom::Error> {
    assert!(data.len() <= MAX_DATA);
    let mut frame = vec![0; SIZE];
    frame[..2].copy_from_slice(&(data.len() as u16).to_be_bytes());
    let end = 2 + data.len();
    frame[2..end].copy_from_slice(data);
    getrandom::fill(&mut frame[end..])?;
    Ok(frame)
}

pub(crate) fn payload_range(size: usize, header: [u8; 2]) -> Option<Range<usize>> {
    let len = usize::from(u16::from_be_bytes(header));
    (size == SIZE && len <= MAX_DATA).then_some(2..2 + len)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_layout_and_random_padding() {
        for len in [0, 1, 256, MAX_DATA - 1, MAX_DATA] {
            let data = vec![0xa5; len];
            let frame = encode(&data).unwrap();
            assert_eq!(frame.len(), 16384);
            assert_eq!(frame[..2], (len as u16).to_be_bytes());
            let range = payload_range(frame.len(), [frame[0], frame[1]]).unwrap();
            assert_eq!(frame[range], data);
        }
        assert_ne!(encode(&[]).unwrap()[2..], encode(&[]).unwrap()[2..]);
    }

    #[test]
    fn rejects_invalid_lengths() {
        assert!(payload_range(SIZE - 1, [0, 0]).is_none());
        assert!(payload_range(SIZE + 1, [0, 0]).is_none());
        assert!(payload_range(SIZE, (MAX_DATA as u16 + 1).to_be_bytes()).is_none());
        assert!(payload_range(SIZE, [0xff, 0xff]).is_none());
    }
}
