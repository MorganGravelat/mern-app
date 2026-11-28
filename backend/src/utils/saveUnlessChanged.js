// Saves a work order only if nobody else saved it since it was loaded.
//
// Without this, two saves that overlap (a technician ticking a box while a GitHub
// commit ticks another) both read the old checklist and the second one silently
// undoes the first. The database writes only when updatedAt still has the value
// it had when the document was loaded; Mongoose then sets the new updatedAt.
//
// Returns true when saved, false when someone else changed it first (nothing was written).
async function saveUnlessChanged(order) {
  order.$where = { updatedAt: order.updatedAt };
  try {
    await order.save();
    return true;
  } catch (err) {
    if (err.name === 'DocumentNotFoundError') return false;
    throw err;
  } finally {
    order.$where = undefined;
  }
}

module.exports = { saveUnlessChanged };
