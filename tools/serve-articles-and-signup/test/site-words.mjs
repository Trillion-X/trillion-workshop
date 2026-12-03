// tools/serve-articles-and-signup/test/site-words.mjs
//
// One example site's words, as a site hands them to createSite (`words`, `signupText`) and to article-pages.mjs: every word a
// reader sees is the site's, so the tests give one site's set and assert that set comes back.

export const WORDS = {
  index_title: 'Articles about guides',
  index_lead: 'Plain words about guides.',
  index_description: 'Every guide, newest first.',
  all_label: 'All',
  shelves_label: 'Shelves',
  byline_prefix: 'Published',
  reading_time: '{minutes} min read',
  related_heading: 'Keep reading',
  questions_heading: 'Questions people ask',
  short_version_heading: 'The short version',
  sources_heading: 'Sources',
  course_heading: 'Go further',
  not_found: 'Not found',
  signup_refused: 'That address does not look right',
  signup_too_many: 'Too many sign-ups from here',
  signup_send_failed: 'We could not send the email. Try again later.',
  check_inbox: 'Check your inbox',
  check_inbox_text: 'We sent a link. Click it to confirm.',
  back_label: 'Back',
  already_subscribed: 'You are already subscribed',
  link_expired: 'This link is no longer valid',
  link_expired_text: 'Sign up again to get a new one.',
  subscribed: 'You are subscribed',
  subscribed_text: 'Thank you.',
  unsubscribe_invalid: 'This link is not valid',
  unsubscribed: 'You are unsubscribed',
};

export const SIGNUP = {
  heading: 'Get the guide checklist',
  markdown: 'A one-page checklist, then a short email every few days.',
  email_label: 'Email',
  email_placeholder: 'you@example.test',
  submit_label: 'Sign up',
  note: 'Send me new articles.',
  trap_field: 'website',
  trap_label: 'Leave this empty',
  confirm: { subject: 'Confirm', body: 'Confirm your address.', button: 'Confirm' },
};
