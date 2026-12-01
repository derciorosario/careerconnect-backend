'use strict';
const { Session, Event, AuditLog, User, MentorProfile } = require('../models');
const { Op } = require('sequelize');

const resolveEventId = async (explicit) => {
  const active = await Event.findOne({
    where: { status: { [Op.notIn]: ['finished', 'closed'] } },
    order: [['starts_at', 'DESC']],
  });
  return active ? active.id : null;
};

const getSessions = async (req, res) => {
  try {
    const { event_id } = req.query;
    const where = event_id ? { event_id } : {};
    const sessions = await Session.findAll({
      where,
      include: [{
        model: MentorProfile,
        as: 'mentorProfiles',
        include: [{ model: User, as: 'user', attributes: ['id', 'name'] }],
      }],
      order: [['starts_at', 'ASC']],
    });
    res.json({ sessions });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const createSession = async (req, res) => {
  try {
    const organizerId = req.userId;
    const { event_id, order, type, title, challenge, starts_at, mentor_ids } = req.body;

    const eventId = await resolveEventId(event_id);
    if (!eventId) {
      return res.status(400).json({ message: 'No active event found.' });
    }

    const sessionType = type || 'masterclass';
    const mentorIds = Array.isArray(mentor_ids) ? mentor_ids : (mentor_ids ? [mentor_ids] : []);

    const session = await Session.create({
      event_id: eventId,
      order: order || 0,
      type: sessionType,
      title,
      challenge: challenge || null,
      starts_at: starts_at || null,
    });

    // Only masterclass sessions can be linked to mentors.
    if (sessionType === 'masterclass' && mentorIds.length > 0) {
      await MentorProfile.update(
        { session_id: session.id },
        { where: { user_id: mentorIds } },
      );
    }

    await AuditLog.create({
      actor_id: organizerId,
      action: 'create_session',
      entity: 'Session',
      entity_id: session.id,
    });

    const created = await Session.findByPk(session.id, {
      include: [{
        model: MentorProfile,
        as: 'mentorProfiles',
        include: [{ model: User, as: 'user', attributes: ['id', 'name'] }],
      }],
    });

    res.status(201).json({ session: created });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const updateSession = async (req, res) => {
  try {
    const organizerId = req.userId;
    const { id } = req.params;
    const { order, type, title, challenge, starts_at, mentor_ids } = req.body;

    const session = await Session.findByPk(id);
    if (!session) {
      return res.status(404).json({ message: 'Session not found' });
    }

    if (order !== undefined) session.order = order;
    if (type !== undefined) session.type = type;
    if (title !== undefined) session.title = title;
    if (challenge !== undefined) session.challenge = challenge;
    if (starts_at !== undefined) session.starts_at = starts_at;

    await session.save();

    // Reassign mentors only for masterclass sessions.
    if (session.type === 'masterclass' && mentor_ids !== undefined) {
      const mentorIds = Array.isArray(mentor_ids) ? mentor_ids : (mentor_ids ? [mentor_ids] : []);
      // Detach any mentor currently linked to this session, then attach the selected ones.
      await MentorProfile.update({ session_id: null }, { where: { session_id: session.id } });
      if (mentorIds.length > 0) {
        await MentorProfile.update({ session_id: session.id }, { where: { user_id: mentorIds } });
      }
    }

    await AuditLog.create({
      actor_id: organizerId,
      action: 'update_session',
      entity: 'Session',
      entity_id: session.id,
    });

    const updated = await Session.findByPk(session.id, {
      include: [{
        model: MentorProfile,
        as: 'mentorProfiles',
        include: [{ model: User, as: 'user', attributes: ['id', 'name'] }],
      }],
    });

    res.json({ session: updated });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const deleteSession = async (req, res) => {
  try {
    const organizerId = req.userId;
    const { id } = req.params;

    const session = await Session.findByPk(id);
    if (!session) {
      return res.status(404).json({ message: 'Session not found' });
    }

    await MentorProfile.update({ session_id: null }, { where: { session_id: id } });

    await session.destroy();

    await AuditLog.create({
      actor_id: organizerId,
      action: 'delete_session',
      entity: 'Session',
      entity_id: id,
    });

    res.json({ message: 'Session deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

module.exports = { getSessions, createSession, updateSession, deleteSession };