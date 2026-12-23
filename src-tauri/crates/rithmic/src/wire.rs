//! One R|Protocol message per binary WebSocket frame.

use crate::proto::Envelope;
use prost::Message;

/// How messages sit in WebSocket frames. The server answers in the framing the client uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Framing {
    /// The bare protobuf message, as Rithmic's own samples send it.
    #[default]
    Raw,
    /// A 4-byte big-endian length, then the message (what several open-source clients send).
    LengthPrefixed,
}

/// A message's bytes framed for sending.
pub fn frame(message: &[u8], framing: Framing) -> Vec<u8> {
    match framing {
        Framing::Raw => message.to_vec(),
        Framing::LengthPrefixed => {
            let mut buf = Vec::with_capacity(message.len() + 4);
            buf.extend_from_slice(&(message.len() as u32).to_be_bytes());
            buf.extend_from_slice(message);
            buf
        }
    }
}

/// The message in a received frame, in either framing. A frame whose first 4 bytes are the
/// big-endian length of the rest is length-prefixed: a bare message can't start that way, as
/// its first byte would be 0 (a field number of 0, which protobuf doesn't allow).
pub fn payload(frame: &[u8]) -> &[u8] {
    if frame.len() >= 4 {
        let n = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
        if n == frame.len() - 4 {
            return &frame[4..];
        }
    }
    frame
}

/// Field 154467 (template_id) as a varint field's key, which Rithmic usually sends first.
const TEMPLATE_KEY: [u8; 3] = [0x98, 0xB6, 0x4B];

/// A message's template id: read straight off the front when it's there (the usual case),
/// otherwise by decoding the message.
pub fn template_id(message: &[u8]) -> Option<i32> {
    if let Some(rest) = message.strip_prefix(&TEMPLATE_KEY) {
        if let Some(v) = varint(rest) {
            return Some(v as i64 as i32);
        }
    }
    Envelope::decode(message).ok().map(|e| e.template_id).filter(|&t| t != 0)
}

fn varint(b: &[u8]) -> Option<u64> {
    let mut v = 0u64;
    for (i, &x) in b.iter().take(10).enumerate() {
        v |= u64::from(x & 0x7f) << (7 * i);
        if x & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{rti, Template};

    #[test]
    fn frames_and_reads_both_ways() {
        let mut m = rti::RequestFrontMonthContract::new();
        m.symbol = Some("ES".into());
        m.exchange = Some("CME".into());
        let bytes = m.encode_to_vec();
        // prost writes fields by tag number, so the id (154467) comes last here; Rithmic's
        // own messages usually lead with it, which `template_id` reads without decoding.
        let mut lead = Vec::new();
        prost::encoding::int32::encode(154467, &151, &mut lead);
        assert!(lead.starts_with(&TEMPLATE_KEY));
        assert_eq!(template_id(&lead), Some(151));
        for framing in [Framing::Raw, Framing::LengthPrefixed] {
            let f = frame(&bytes, framing);
            assert_eq!(f.len(), bytes.len() + if framing == Framing::Raw { 0 } else { 4 });
            let p = payload(&f);
            assert_eq!(p, &bytes[..]);
            assert_eq!(template_id(p), Some(113));
            assert_eq!(rti::RequestFrontMonthContract::decode(p).unwrap().symbol(), "ES");
        }
    }

    #[test]
    fn finds_the_template_id_anywhere() {
        // A message with another field first: the id is still found by decoding.
        let mut buf = Vec::new();
        prost::encoding::string::encode(110100, &"ESZ6".to_string(), &mut buf);
        prost::encoding::int32::encode(154467, &150, &mut buf);
        assert_eq!(template_id(&buf), Some(150));
        assert_eq!(template_id(&[]), None);
        // A frame too short for a length prefix is read as it is.
        assert_eq!(payload(&[0x08, 0x01]), &[0x08, 0x01]);
    }
}
