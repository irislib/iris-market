//! Names of the people in this profile's chats and orders, so they are still there
//! without a connection. They stay in the encrypted store: the public cache must not
//! say who somebody trades with.
use super::*;

const MAX_NAME_BYTES: usize = 16 * 1024;

impl Messaging {
    fn knows(&self, person: &str) -> bool {
        self.state.conversations.contains_key(person)
            || self.state.orders.participants().contains(person)
    }

    /// Keeps the newest signed profile of somebody this person deals with.
    pub(crate) fn remember_name(&mut self, event: &Event) -> MessagingResult<()> {
        let person = event.pubkey.to_hex();
        let older = |old: &Event| {
            (old.created_at, std::cmp::Reverse(old.id))
                < (event.created_at, std::cmp::Reverse(event.id))
        };
        if event.kind != Kind::Metadata
            || event.pubkey == self.owner
            || !self.state.names.get(&person).is_none_or(older)
            || !self.knows(&person)
            || event.as_json().len() > MAX_NAME_BYTES
        {
            return Ok(());
        }
        let known = self.state.orders.participants();
        self.transaction(|this| {
            let conversations = &this.state.conversations;
            this.state
                .names
                .retain(|id, _| conversations.contains_key(id) || known.contains(id));
            this.state.names.insert(person, event.clone());
            Ok(())
        })
    }

    pub(crate) fn names(&self) -> impl Iterator<Item = &Event> {
        self.state.names.values()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::EventBuilder;

    #[test]
    fn names_of_people_in_chats_are_kept_and_of_strangers_are_not() {
        let dir = tempfile::tempdir().unwrap();
        let (me, nina, stranger) = (Keys::generate(), Keys::generate(), Keys::generate());
        let named = |keys: &Keys, name: &str, at: u64| {
            EventBuilder::new(Kind::Metadata, format!(r#"{{"name":"{name}"}}"#))
                .custom_created_at(nostr::Timestamp::from(at))
                .sign_with_keys(keys)
                .unwrap()
        };
        let (old, new) = (named(&nina, "Nina", 10), named(&nina, "Nina K", 20));
        {
            let mut messaging = Messaging::open(dir.path(), me.clone()).unwrap();
            messaging
                .remember_name(&named(&nina, "Too early", 5))
                .unwrap();
            assert_eq!(messaging.names().count(), 0);
            messaging.open_contact(&nina.public_key().to_hex()).unwrap();
            messaging.remember_name(&new).unwrap();
            messaging.remember_name(&old).unwrap();
            messaging
                .remember_name(&named(&stranger, "Somebody", 20))
                .unwrap();
            messaging.remember_name(&named(&me, "Me", 20)).unwrap();
        }
        let messaging = Messaging::open(dir.path(), me).unwrap();
        let kept: Vec<_> = messaging.names().cloned().collect();
        assert_eq!(kept, [new]);
    }
}
