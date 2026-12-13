/** Premium membership rules. user.premium = { active, until (ISO, null = lifetime), since } */
const PLAN_MONTHS = [1, 3, 6, 12];

const isPremium = (user, now = new Date()) =>
    Boolean(user?.premium?.active) && (!user.premium.until || new Date(user.premium.until) > now);

function addMonths(from, months) {
    const date = new Date(from);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, lastDay)); // 31 Jan + 1 month = end of February
    return date;
}

/** Returns { until, plan } or null when the request is invalid. Custom dates end at midnight, Bangladesh time. */
function premiumPeriod({ months, until, lifetime } = {}, now = new Date()) {
    if (lifetime === true) return { until: null, plan: 'Lifetime' };
    if (PLAN_MONTHS.includes(months)) return { until: addMonths(now, months).toISOString(), plan: `${months} month${months > 1 ? 's' : ''}` };
    if (typeof until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(until)) {
        const end = new Date(`${until}T23:59:59+06:00`);
        if (end > now && end.toISOString().slice(0, 10) === until) return { until: end.toISOString(), plan: 'Custom date' };
    }
    return null;
}

module.exports = { isPremium, premiumPeriod, addMonths };
