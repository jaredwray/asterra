//! The unread count on the app icon: the sum of the counts that each workspace sets.

use std::collections::HashMap;

/// The largest count of one workspace.
pub const MAX_COUNT: i64 = 99_999;

#[derive(Debug, Default)]
pub struct Badges {
	counts: HashMap<String, i64>,
}

impl Badges {
	pub fn new() -> Self {
		Self::default()
	}

	/// Sets the count of a workspace, and returns the total for the icon, or `None` for no badge.
	pub fn set(&mut self, workspace_id: &str, count: i64) -> Option<i64> {
		let count = count.clamp(0, MAX_COUNT);
		if count == 0 {
			self.counts.remove(workspace_id);
		} else {
			self.counts.insert(workspace_id.to_owned(), count);
		}
		self.total()
	}

	/// Forgets a removed workspace, and returns the new total.
	pub fn remove(&mut self, workspace_id: &str) -> Option<i64> {
		self.counts.remove(workspace_id);
		self.total()
	}

	/// True when the workspace has a count above 0. The workspace rail shows only this dot, not the count.
	pub fn unread(&self, workspace_id: &str) -> bool {
		self.counts.contains_key(workspace_id)
	}

	pub fn total(&self) -> Option<i64> {
		let total: i64 = self.counts.values().sum();
		(total > 0).then_some(total)
	}
}
