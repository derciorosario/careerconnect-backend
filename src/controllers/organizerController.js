'use strict';
const {
  User, MentorProfile, MenteeProfile, Registration, Round, Match, Feedback,
  Connection, MentorshipRequest, SurveyResponse, Event, AuditLog, RegistrationConfig,
} = require('../models');
const { Op } = require('sequelize');
const { sendEmail, mentorApprovedEmailHtml, menteeApprovedEmailHtml, welcomeEmailHtml, digitalTicketEmailHtml, manualVerificationEmailHtml, genericNotificationEmailHtml } = require('../utils/email');
const { notifyWhatsApp } = require('../utils/whatsapp');
const { DEFAULT_REGISTRATION_CONFIG } = require('../utils/registrationDefaults');

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

// When true, mentees must be approved before receiving their digital ticket.
// Keep in sync with MENTEE_REQUIRES_APPROVAL in authController.js / .env.
const MENTEE_REQUIRES_APPROVAL = String(process.env.MENTEE_REQUIRES_APPROVAL || 'false').toLowerCase() === 'true';

const getDashboard = async (req, res) => {
  try {
    const totalUsers = await User.count();
    const mentors = await User.count({ where: { role: 'mentor' } });
    const mentees = await User.count({ where: { role: 'mentee' } });
    const organizers = await User.count({ where: { role: 'organizer' } });

    const pendingMentors = await MentorProfile.count({ where: { approval: 'pending' } });
    const approvedMentors = await MentorProfile.count({ where: { approval: 'approved' } });

    const pendingMentees = await MenteeProfile.count({ where: { approval: 'pending' } });
    const approvedMentees = await MenteeProfile.count({ where: { approval: 'approved' } });

    const registrations = await Registration.count();
    const present = await Registration.count({ where: { status: 'present' } });

    const currentRound = await Round.findOne({
      where: { status: 'running' },
      order: [['break_no', 'ASC'], ['round_no', 'ASC']],
    });

    const totalMatches = await Match.count();
    const totalConnections = await Connection.count();
    const totalMentorshipRequests = await MentorshipRequest.count();
    const acceptedMentorships = await MentorshipRequest.count({ where: { status: 'accepted' } });

    const surveys = await SurveyResponse.findAll();
    const avgRating = surveys.length > 0
      ? surveys.reduce((sum, s) => sum + s.rating, 0) / surveys.length
      : 0;

    res.json({
      stats: {
        totalUsers, mentors, mentees, organizers,
        pendingMentors, approvedMentors,
        pendingMentees, approvedMentees,
        registrations, present,
        totalMatches, totalConnections, totalMentorshipRequests, acceptedMentorships,
        avgRating, totalSurveys: surveys.length,
      },
      currentRound,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const getRegistrations = async (req, res) => {
  try {
    const { role, status } = req.query;
    const where = {};
    if (status) where.status = status;

    const registrations = await Registration.findAll({
      where,
      include: [
        {
          model: User,
          as: 'user',
          where: role ? { role } : { role: { [Op.ne]: 'organizer' } },
          attributes: ['id', 'name', 'email', 'phone', 'role', 'photo_url', 'linkedin_url', 'emailVerified'],
          include: [
            { model: MentorProfile, as: 'mentorProfile', attributes: { exclude: ['user_id', 'created_at', 'updated_at'] } },
            { model: MenteeProfile, as: 'menteeProfile', attributes: { exclude: ['user_id', 'created_at', 'updated_at'] } },
          ],
        },
        { model: Event, as: 'event' },
      ],
      order: [['created_at', 'DESC'], ['id', 'DESC']],
    });
    res.json({ registrations });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const approveMentor = async (req, res) => {
  try {
    const { mentor_id, action } = req.body; // action: 'approve' or 'reject'
    const organizerId = req.userId;

    const user = await User.findByPk(mentor_id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Pick the profile that matches the user's role (mentor or mentee).
    const ProfileModel = user.role === 'mentee' ? MenteeProfile : MentorProfile;
    const profile = await ProfileModel.findOne({ where: { user_id: mentor_id } });
    if (!profile) {
      return res.status(404).json({ message: `${user.role === 'mentee' ? 'Mentee' : 'Mentor'} profile not found` });
    }

    const roleLabel = user.role == 'mentee' ? 'mentorado' : 'mentor';

    profile.approval = action === 'approve' ? 'approved' : 'rejected';
    profile.approved_by = organizerId;
    profile.approved_at = new Date();
    await profile.save();

    if (user) {
      const canEmail = user.notify_email !== false;
      const canWhatsapp = user.notify_whatsapp !== false;
      try {
        if (canEmail) {
          const approvedTemplate = user.role === 'mentee' ? menteeApprovedEmailHtml : mentorApprovedEmailHtml;
          sendEmail({
            to: user.email,
            subject: action === 'approve' ? `${roleLabel === 'mentor' ? 'Mentor' : 'Mentorado'} aprovado - Career Connect` : `Candidatura de ${roleLabel} - Career Connect`,
            text: `Olá ${user.name}, a sua candidatura de ${roleLabel} foi ${action === 'approve' ? 'aprovada' : 'rejeitada'}.`,
            html: approvedTemplate({ name: user.name, approved: action === 'approve' }),
          });
        }

        // Send the same notification via WhatsApp (if enabled and the user has a phone number)
        if (canWhatsapp) {
           notifyWhatsApp(user.phone, `Olá ${user.name}, a sua candidatura de ${roleLabel} no Career Connect foi ${action === 'approve' ? 'aprovada' : 'rejeitada'}.\n\n${FRONTEND_URL}`);
        }
      } catch (emailErr) {
        console.error(`Failed to send ${roleLabel} approval email:`, emailErr.message);
      }

      // Welcome message once approved (email + WhatsApp).
      if (action === 'approve') {
        const welcomeText = user.role === 'mentee'
          ? `Olá ${user.name}, bem-vindo(a) ao Career Connect! A sua candidatura foi aprovada. Já pode entrar na sua área e começar a explorar mentores.`
          : `Olá ${user.name}, bem-vindo(a) ao Career Connect como mentor! A sua candidatura foi aprovada. Já pode entrar na sua área e começar a receber mentorados.`;
        try {
          if (canEmail) {
            sendEmail({
              to: user.email,
              subject: 'Bem-vindo(a) ao Career Connect',
              text: welcomeText,
              html: welcomeEmailHtml({ name: user.name, role: user.role }),
            });
          }
          if (canWhatsapp) {
            notifyWhatsApp(user.phone, `${welcomeText}\n\n${FRONTEND_URL}`);
          }
        } catch (welcomeErr) {
          console.error(`Failed to send ${roleLabel} welcome message:`, welcomeErr.message);
        }

        // For mentees that required approval: send the digital ticket only now.
        if (user.role === 'mentee' && MENTEE_REQUIRES_APPROVAL) {
          try {
            const registration = await Registration.findOne({ where: { user_id: user.id } });
            const ticketCode = registration?.ticket_code || null;
            const qrPayload = registration?.qr_payload || null;
            if (ticketCode) {
              const checkinUrl = `${FRONTEND_URL}/checkin?ticket_code=${ticketCode}`;
              if (canEmail) {
                sendEmail({
                  to: user.email,
                  subject: 'O seu bilhete digital - Career Connect',
                  text: `O seu registo foi concluído. Bilhete: ${ticketCode}. Código curto: ${ticketCode}.`,
                  html: digitalTicketEmailHtml({ name: user.name, ticketCode, qrPayload, checkinUrl }),
                });
              }
              if (canWhatsapp) {
                 notifyWhatsApp(user.phone, `Olá, ${user.name}! O seu registo no Career Connect foi concluído. Bilhete: ${ticketCode}. Apresente este código no evento.\n\n${FRONTEND_URL}`);
              }
            }
          } catch (ticketErr) {
            console.error('Failed to send mentee digital ticket:', ticketErr.message);
          }
        }
      }
    }

    await AuditLog.create({
      actor_id: organizerId,
      action: action === 'approve' ? `approve_${user.role}` : `reject_${user.role}`,
      entity: user.role === 'mentee' ? 'MenteeProfile' : 'MentorProfile',
      entity_id: profile.id,
    });

    res.json({ profile });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const getRoundStatus = async (req, res) => {
  try {
    const rounds = await Round.findAll({
      order: [['break_no', 'ASC'], ['round_no', 'ASC']],
      include: [{
        model: Match,
        as: 'matches',
        include: [{ model: User, as: 'mentor', attributes: ['id', 'name', 'photo_url'] }],
      }],
    });
    res.json({ rounds });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const getReports = async (req, res) => {
  try {
    const registrations = await Registration.findAll();
    const present = await Registration.count({ where: { status: 'present' } });
    const conversations = await Feedback.count();
    const mutualConnections = await Connection.count({ where: { origin: 'mutual' } });
    const mentorships = await MentorshipRequest.count({ where: { status: 'accepted' } });

    const surveys = await SurveyResponse.findAll();
    const avgRating = surveys.length > 0
      ? surveys.reduce((sum, s) => sum + s.rating, 0) / surveys.length
      : 0;
    const avgNPS = surveys.length > 0
      ? surveys.reduce((sum, s) => sum + (s.nps || 0), 0) / surveys.length
      : 0;

    // Oferta e procura por área, a partir da base de dados.
    // Oferta = mentores com interesse na área; Procura = mentorados com interesse na área.
    const config = await RegistrationConfig.findOne({ order: [['created_at', 'DESC']] });
    const areas = (config && Array.isArray(config.areas) && config.areas.length > 0)
      ? config.areas
      : DEFAULT_REGISTRATION_CONFIG.areas;

    const mentorProfiles = await MentorProfile.findAll({ attributes: ['interests'] });
    const menteeProfiles = await MenteeProfile.findAll({ attributes: ['interests'] });
    const totalMentors = mentorProfiles.length;
    const totalMentees = menteeProfiles.length;
    const countArea = (profiles, area) => profiles.reduce(
      (sum, p) => sum + (Array.isArray(p.interests) && p.interests.includes(area) ? 1 : 0),
      0,
    );
    const areaSupplyDemand = areas.map((area) => {
      const supplyCount = countArea(mentorProfiles, area);
      const demandCount = countArea(menteeProfiles, area);
      return {
        area,
        supply: totalMentors > 0 ? Math.round((supplyCount / totalMentors) * 100) : 0,
        demand: totalMentees > 0 ? Math.round((demandCount / totalMentees) * 100) : 0,
      };
    });

    res.json({
      totalRegistrations: registrations.length,
      present,
      presenceRate: registrations.length > 0 ? (present / registrations.length) * 100 : 0,
      conversations,
      mutualConnections,
      mentorships,
      avgRating,
      avgNPS,
      totalSurveys: surveys.length,
      areaSupplyDemand,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// Send a fresh email-verification code to a selected list of unverified users.
// The email points them to the login page's "Código de confirmação" tab with
// their email already filled in.
const resendVerification = async (req, res) => {
  try {
    const { user_ids: userIds } = req.body;
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ message: 'Seleccione pelo menos um utilizador.' });
    }

    const users = await User.findAll({
      where: {
        id: { [Op.in]: userIds },
        emailVerified: false,
        role: { [Op.ne]: 'organizer' },
      },
    });

    if (users.length === 0) {
      return res.status(400).json({ message: 'Nenhum utilizador por verificar encontrado.' });
    }

    const results = await Promise.all(users.map(async (user) => {
      try {
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        user.otp_code = otp;
        //user.otp_expires_at = new Date(Date.now() + 10 * 60 * 1000);
        user.otp_expires_at = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
        await user.save();

        const verifyUrl = `${FRONTEND_URL}/entrar?tab=otp&email=${encodeURIComponent(user.email)}&code=${otp}`;
        sendEmail({
          to: user.email,
          subject: `Verifique o seu email - Career Connect: ${otp}`,
          text: `Olá, ${user.name}! A equipa pediu para confirmar o seu email. Abra a página de entrada no separador «Código de confirmação» e introduza o código ${otp}. Aceda: ${verifyUrl}\n\nVálido por 10 minutos.`,
          html: manualVerificationEmailHtml({ name: user.name, code: otp, verifyUrl }),
        });

        notifyWhatsApp(user.phone, `Olá, ${user.name}! O seu código de verificação do Career Connect é: ${otp}. Use o código para concluir a confirmação do seu email. \n\n${verifyUrl}`);

        return { id: user.id, email: user.email, status: 'sent' };
      } catch (err) {
        return { id: user.id, email: user.email, status: 'error', message: err.message };
      }
    }));

    const sent = results.filter((r) => r.status === 'sent').length;
    res.json({ message: `${sent} de ${results.length} código(s) enviado(s).`, results });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// Send a custom message (email + WhatsApp) to a selected list of users.
const sendCustomMessage = async (req, res) => {
  try {
    const { user_ids: userIds, subject, message } = req.body;
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ message: 'Seleccione pelo menos um utilizador.' });
    }
    if (!message || !String(message).trim()) {
      return res.status(400).json({ message: 'A mensagem não pode estar vazia.' });
    }
    const subjectText = (subject && String(subject).trim()) || 'Mensagem da organização - Career Connect';

    const users = await User.findAll({
      where: { id: { [Op.in]: userIds }, role: { [Op.ne]: 'organizer' } },
      attributes: ['id', 'name', 'email', 'phone', 'notify_email', 'notify_whatsapp'],
    });

    if (users.length === 0) {
      return res.status(400).json({ message: 'Nenhum utilizador encontrado.' });
    }

    const results = await Promise.all(users.map(async (user) => {
      try {
        if (user.notify_email !== false && user.email) {
          sendEmail({
            to: user.email,
            subject: subjectText,
            //text: `Olá, ${user.name}!\n\n${message}\n\n${FRONTEND_URL}`,
            text: `${message}\n\n${FRONTEND_URL}`,
            html: genericNotificationEmailHtml({ name: user.name, subject: subjectText, text: message }),
          });
          console.log('-hi')
        }
        if (user.notify_whatsapp !== false && user.phone) {
          notifyWhatsApp(user.phone, `Olá, ${user.name}! ${message}\n\n${FRONTEND_URL}`);
        }
        return { id: user.id, email: user.email, status: 'sent' };
      } catch (err) {
        return { id: user.id, email: user.email, status: 'error', message: err.message };
      }
    }));

    const sent = results.filter((r) => r.status === 'sent').length;
    res.json({ message: `Mensagem enviada a ${sent} de ${results.length} utilizador(es).`, results });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

module.exports = { getDashboard, getRegistrations, approveMentor, getRoundStatus, getReports, resendVerification, sendCustomMessage };
