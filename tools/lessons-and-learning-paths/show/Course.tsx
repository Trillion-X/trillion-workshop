// tools/lessons-and-learning-paths/show/Course.tsx
//
// PURPOSE
//   The screen of tool:read-a-course: one course with its lessons in order, each a link to its lesson, a mark on the lessons
//   the learner has done, and how many that is. A page and an AI app draw the same screen from the same answer.
//
// NON-NEGOTIABLE INVARIANTS
//   1. View is pure: no fetch and no window while it renders. Its props are the answer of the read (do-work/courses.ts
//      readCourse) and a few words and slots the host may add; nothing is read from a database here.
//   2. A lesson's address is the one the read gave (href); the screen makes none.
//   3. The course's picture is drawn only when the answer gives one, at the address image_template makes of it; nothing is
//      guessed here.
//   2b. The membership button is the shared CheckoutButton: a plain post to the page row's action with its hidden fields; the
//      screen knows nothing of price or payment.
//   3a. Every lesson the answer lists is a lesson row, so every one is drawn as a link to its address.
//   3b. A done mark is drawn only for a lesson the answer marks done, and the count is the answer's own doneCount.
//   3c. The page fits the narrowest screen: a lesson's title wraps inside its row (the Button's `wrap`), never one line
//       wider than the page, which widened the whole course column and cut the title and buttons off at 390 wide (Nov 30
//       2026). The picture is a 16:9 cover crop, so a 480x360 still with baked-in black bands shows only the picture.
//   4. Everything drawn is a shared part (Text, Button, ProgressBar); no raw HTML and no inline styling. A host that wants a
//      button of its own (a membership, a checkout) passes it as `action`; nothing about payment is known here.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Button } from '../../ui/show/button/Button.tsx';
import { Card } from '../../ui/show/card/Card.tsx';
import { CheckoutButton, type CheckoutButtonProps } from '../../ui/show/pricing/CheckoutButton.tsx';
import { LiveFrame } from '../../ui/show/live-frame/LiveFrame.tsx';
import { MediaFrame } from '../../ui/show/media-frame/MediaFrame.tsx';
import { ProgressBar } from '../../ui/show/progress-bar/ProgressBar.tsx';
import { Text } from '../../ui/show/text/Text.tsx';
import type { CourseAnswer } from '../do-work/courses.ts';
import { COVER_16_9 } from './CourseList.tsx';

export type CourseProps = CourseAnswer & {
  /** A part the host draws under the description (a button to join, a link to continue). */
  action?: React.ReactNode;
  /** The page headline, when it differs from the course name. */
  heading?: string;
  /** Where a course's picture is, with {image} standing for the course's own picture id (the course's first lesson's thumbnail). */
  image_template?: string;
  /** The word after the count of lessons, singular and plural. */
  lessonWords?: { one: string; many: string };
  /** The words said of a lesson the learner has done. */
  doneLabel?: string;
  /** The membership the course page sells: a post to a checkout, drawn under the header, and again after the lessons when `repeat` is given. */
  join?: CheckoutButtonProps & { note?: string; repeat?: { heading: string; lead?: string } };
  /** Draw the public landing page's introduction and course preview together. */
  landing?: boolean;
  /** The headings of the three cards, and the word that follows the course category. */
  cardWords?: { learn: string; contents: string; requirements: string; course: string };
};

const WORDS = { lessons: { one: 'lesson', many: 'lessons' }, done: 'Done', cards: { learn: 'What you will learn', contents: 'What is in it', requirements: 'Before you start', course: 'course' } } as const;

// One of the three cards: a heading over the course row's own list; no card for an empty list.
function ListCard({ heading, items, name }: { heading: string; items: readonly string[]; name: string }) {
  if (items.length === 0) return null;
  return (
    <Card as="section" variant="surface" layout="stack" data-course-card={name}>
      <Text as="h3" variant="heading-lg">{heading}</Text>
      <Text as="ul" className="m-0 grid list-none gap-2 p-0">{items.map(item => <Text as="li" key={item}>{item}</Text>)}</Text>
    </Card>
  );
}

export function View({ course, lessons, doneCount, action, heading, join, landing = false, image_template = '{image}', lessonWords = WORDS.lessons, doneLabel = WORDS.done, cardWords = WORDS.cards }: CourseProps) {
  const count = `${lessons.length} ${lessons.length === 1 ? lessonWords.one : lessonWords.many}`;
  const percentage = lessons.length === 0 ? 0 : Math.round((doneCount / lessons.length) * 100);
  const progress = doneCount > 0 ? `${doneCount} of ${count} ${doneLabel.toLowerCase()}` : count;
  const preview = course.image
    ? <MediaFrame url={image_template.replace('{image}', course.image)} mediaType="image/jpeg" label={course.title} transform={{ aspectRatio: '16:9', keepAspectRatio: false }} />
    : course.preview_video_id
      ? <LiveFrame src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(course.preview_video_id)}`} title={course.title} allow="encrypted-media; picture-in-picture; fullscreen" />
      : null;

  return (
    <Text as="section" className={landing ? 'grid gap-10' : 'grid gap-6'} data-course={course.slug}>
      <Text as="div" data-course-intro className={landing && preview ? 'grid items-center gap-8 lg:grid-cols-2' : 'grid gap-6'}>
        <Text as="header" className={landing ? 'grid min-w-0 justify-items-start gap-4' : 'grid gap-3'}>
          <Text as="h1" variant={landing ? 'display' : 'title'} leading={landing ? 'tight' : undefined} className={landing ? 'text-balance' : undefined}>{heading?.trim() || course.title}</Text>
          {course.description === '' ? null : <Text as="p" color="muted" className={landing ? 'max-w-prose text-pretty' : undefined}>{course.description}</Text>}
          {action ?? null}
          {join === undefined ? null : <CheckoutButton action={join.action} hiddenFields={join.hiddenFields} label={join.label} choose={join.choose} />}
          {join?.note === undefined || join.note === '' ? null : <Text as="p" variant="caption" color="muted" className={landing ? 'max-w-prose text-pretty' : undefined}>{join.note}</Text>}
        </Text>
        {preview}
      </Text>
      <Text as="div" className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]" data-course-cards>
        <ListCard heading={cardWords.learn} items={course.learning_objectives ?? []} name="learn" />
        <ListCard heading={cardWords.contents} items={course.features ?? []} name="contents" />
        <ListCard heading={cardWords.requirements} items={course.requirements ?? []} name="requirements" />
      </Text>
      {/* A public landing page shows the course's short description on its card already: drawn again over the lessons it is a
          second label saying the same thing (Dec 3 2026 review), so only a member's course page heads its lessons with it. */}
      {landing || course.short_description === undefined || course.short_description === '' ? null : <Text as="h2" variant="heading-lg" data-course-lessons-heading>{course.short_description}</Text>}
      {!landing || doneCount > 0 ? <Text as="div" className="grid gap-2" data-course-progress={`${doneCount}/${lessons.length}`}>
        <Text as="p" variant="label" color="muted">{course.category ? `${course.category} ${cardWords.course} · ${progress}` : progress}</Text>
        <ProgressBar percentage={percentage} color="var(--color-success)" />
      </Text> : null}
      <Text as="ol" className="m-0 grid list-none gap-2 p-0">
        {lessons.map(lesson => (
          <Text as="li" key={lesson.id} data-lesson={lesson.id} data-done={lesson.done ? 'true' : 'false'}>
            <Button variant="ghost" wrap href={lesson.href} className="h-auto w-full justify-start gap-3 py-2 text-start">
              {lesson.image ? <MediaFrame url={lesson.image} mediaType="image/jpeg" label={lesson.title} transform={COVER_16_9} className="w-20 shrink-0 sm:w-28" /> : null}
              {landing ? null : <Text as="span" color="muted">{lesson.position}</Text>}
              <Text as="span" className="min-w-0">{lesson.title}</Text>
              {lesson.done ? <Text as="span" variant="label" color="success">{doneLabel}</Text> : null}
            </Button>
          </Text>
        ))}
      </Text>
      {join?.repeat === undefined ? null : (
        <Text as="section" className="grid justify-items-center gap-3 text-center" data-course-join-again>
          <Text as="h2" variant={landing ? 'heading-2xl' : 'title'}>{join.repeat.heading}</Text>
          {join.repeat.lead === undefined || join.repeat.lead === '' ? null : <Text as="p" color="muted">{join.repeat.lead}</Text>}
          <CheckoutButton action={join.action} hiddenFields={join.hiddenFields} label={join.label} choose={join.choose} />
        </Text>
      )}
    </Text>
  );
}
