// tools/lessons-and-learning-paths/show/CourseList.tsx
//
// PURPOSE
//   The screen of tool:read-the-courses: every course a pursuit offers as one card each (its picture, its title and its short
//   description; no label line over the title, Dec 3 2026 design review: a label line says nothing a sentence would not), in the order the answer gives, each card a link to its course page. A
//   page and an AI app draw the same screen from the same answer, and every prop is a plain JSON value, so a page row can
//   place it. CourseCards is the card list alone: the catalogue draws it under its heading, and a course page draws the same
//   cards as its other courses (CourseLinks.tsx), so a course looks one way wherever it is listed.
//
// NON-NEGOTIABLE INVARIANTS
//   1. View is pure: no fetch and no window while it renders. Its props are the answer of the read (do-work/courses.ts
//      readCourses) and a few words and addresses the page row gives: `heading`, `base_path` (where a course page is, the
//      slug is added) and `image_template` (an address with {image} where the course's picture id goes).
//   2. A course with no picture draws no picture; no courses draws the heading alone.
//   3. A card's address is base_path plus the slug, encoded; the screen makes no other address.
//   4. Everything drawn is a shared part (Text, Button, MediaFrame, and the marketing page's SectionShell);
//      no raw HTML and no inline styling.
//   5. A card stays inside its column at every width: its link is a Button given `wrap` (a Button keeps its label on one
//      line otherwise, so a long description set the card's width and the cards ran over each other and past the page's
//      left edge, live on /courses Nov 25-26 2026), and one column of `grid-cols-1` so the picture fills the card whatever
//      the length of its words.
//   6. The list sits in the site's section frame (SectionShell, default size: the nav's width, the home page sections'
//      side padding) and its heading is the site's page heading: Text's display variant, the look's --font-size-display
//      token, the same size a course page's own heading is drawn at (Course.tsx, landing), so a page heading has one scale. The frame's padding and centring come from the page shell (PageShell) the page row places around
//      the page's main node, as a course page's row does.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import React from 'react';
import { Button } from '../../ui/show/button/Button.tsx';
import { MediaFrame, type MediaFrameTransform } from '../../ui/show/media-frame/MediaFrame.tsx';
import { SectionShell } from '../../ui/show/marketing-page/MarketingPagePrimitives.tsx';
import { Text } from '../../ui/show/text/Text.tsx';
import type { CatalogueAnswer } from '../do-work/courses.ts';

export type CourseListProps = CatalogueAnswer & {
  heading?: string;
  base_path?: string;
  image_template?: string;
};

// A course's picture fills a 16:9 frame (cover): a video still that holds a 16:9 picture between black bands (YouTube's
// 480x360 hqdefault) shows only the picture.
export const COVER_16_9: MediaFrameTransform = { aspectRatio: '16:9', keepAspectRatio: false };

/** The course cards alone: the catalogue's list, and the other courses under a course page. */
export function CourseCards({ courses, base_path = '/courses', image_template = '{image}' }: Omit<CourseListProps, 'heading'>) {
  const base = base_path.replace(/\/+$/, '');
  return (
    <Text as="ul" className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
      {courses.map(course => (
        <Text as="li" key={course.slug} data-course={course.slug}>
          <Button variant="ghost" wrap href={`${base}/${encodeURIComponent(course.slug)}`} className="grid h-auto w-full grid-cols-1 gap-3 p-0 text-start">
            {course.image ? <MediaFrame url={image_template.replace('{image}', course.image)} mediaType="image/jpeg" label={course.title} transform={COVER_16_9} /> : null}
            <Text as="span" variant="heading-lg">{course.title}</Text>
            {course.short_description ? <Text as="span" color="muted">{course.short_description}</Text> : null}
          </Button>
        </Text>
      ))}
    </Text>
  );
}

export function View({ heading, ...cards }: CourseListProps) {
  return (
    <SectionShell paddingY="compact">
      <Text as="section" className="grid gap-10" data-course-list>
        {heading ? <Text as="h1" variant="display" leading="tight" className="text-center text-balance">{heading}</Text> : null}
        <CourseCards {...cards} />
      </Text>
    </SectionShell>
  );
}
