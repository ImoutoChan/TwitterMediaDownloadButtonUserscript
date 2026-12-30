// ==UserScript==
// @name        Twitter Media Download Button
// @match       *://twitter.com/*
// @match       *://x.com/*
// @grant       GM_addStyle
// @grant       GM_xmlhttpRequest
// @grant       GM_download
// @grant       GM_info
// @grant       unsafeWindow
// @run-at      document-start
// @connect     pbs.twimg.com
// @connect     video.twimg.com
// @connect     cdn.syndication.twimg.com
// @version     1.5.5
// @author      ImoutoChan
// @description Downloads media (videos/images) from Twitter
// @homepageURL https://github.com/ImoutoChan/TwitterMediaDownloadButtonUserscript
// @downloadURL https://github.com/ImoutoChan/TwitterMediaDownloadButtonUserscript/raw/master/TwitterMediaDownloadButton.user.js
// @updateURL   https://github.com/ImoutoChan/TwitterMediaDownloadButtonUserscript/raw/master/TwitterMediaDownloadButton.user.js
// ==/UserScript==

(function() {
    "use strict";

    const postLinkSelector = 'a[href*="/status/"]';
    const newActionSelector = '[data-engagement-action="reply"], [data-engagement-action="share"]';
    const legacyActionSelector = '[data-testid="reply"], [data-testid="retweet"], [data-testid="like"], [data-testid="unlike"]';
    const actionsSelector = '.tmd-action-wrapper';
    const downloadIcon = 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z';
    const copyIcon = 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12zM20 5H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h12z';
    const copiedIcon = 'm9 16-4-4-1.4 1.4L9 18.8 20.4 7.4 19 6z';
    const requestTimeout = 15000;
    const videoIdleTimeout = 60000;

    const videoCache = new Map();
    observeGraphql();

    const styles =
        '.tmd-action-wrapper { display: flex; align-items: center; flex-shrink: 0; gap: 4px; margin-inline-start: 4px; }' +
        '.tmd-action-item { display: inline-flex; align-items: center; justify-content: center; ' +
            'width: 34px; height: 34px; padding: 0; border: 0; border-radius: 50%; ' +
            'background: transparent; color: var(--x-fg-secondary, #536471); cursor: pointer; }' +
        '.tmd-action-wrapper--compact .tmd-action-item { height: 24px; }' +
        '.tmd-action-item:hover, .tmd-action-item:focus-visible { ' +
            'background: rgba(29, 155, 240, 0.1); color: rgb(29, 155, 240); }' +
        '.tmd-action-item:disabled { opacity: 0.5; cursor: progress; }' +
        '.tmd-action-item svg { width: 19px; height: 19px; fill: currentColor; }' +
        '.tmd-action-item[aria-busy="true"] { opacity: 1; }' +
        '.tmd-action-item[aria-busy="true"] svg { display: none; }' +
        '.tmd-action-item[aria-busy="true"]::after { content: ""; box-sizing: border-box; ' +
            'width: 19px; height: 19px; border: 2px solid currentColor; ' +
            'border-inline-end-color: transparent; border-radius: 50%; }' +
        '@media (prefers-reduced-motion: no-preference) { ' +
            '.tmd-action-item[aria-busy="true"]::after { animation: tmd-spin 0.8s linear infinite; } }' +
        '@keyframes tmd-spin { to { transform: rotate(360deg); } }';

    function ownElements(post, selector) {
        return Array.from(post.querySelectorAll(selector)).filter(element => element.closest('article') === post);
    }

    function parsePostLink(href) {
        const match = href?.match(/^(?:https?:\/\/(?:www\.)?(?:x|twitter)\.com)?(\/([a-z0-9_]{1,15})\/status\/(\d+))(?:[/?#]|$)/i);
        if (match) return { path: match[1], username: match[2], id: match[3] };
        return null;
    }

    function getPostInfo(post) {
        const parent = post.parentElement;
        if (!parent) return null;
        const wrapper = parent.closest('[data-href*="/status/"]');
        const wrapperPath = wrapper?.closest('article') === parent.closest('article') ?
            wrapper?.getAttribute('data-href') : null;
        const links = ownElements(post, postLinkSelector);
        const timeLink = links.find(link => link.querySelector('time[datetime]'));
        const exactLink = links.find(link => /\/status\/\d+(?:[?#]|$)/.test(link.getAttribute('href')));
        const info = [wrapperPath, timeLink?.getAttribute('href'), exactLink?.getAttribute('href'),
            links[0]?.getAttribute('href')].map(parsePostLink).find(Boolean);
        if (!info) return null;

        const time = timeLink?.querySelector('time').dateTime;
        // The redesigned site renders localized text instead of a <time> element.
        const timestamp = BigInt(info.id) >> 22n;
        const date = new Date(time || (timestamp > 0n ? Number(timestamp) + 1288834974657 : NaN));
        info.date = Number.isNaN(date.getTime()) ? '' : [
            date.getFullYear(), date.getMonth() + 1, date.getDate()
        ].map(part => String(part).padStart(2, '0')).join('');
        return info;
    }

    function findActionBar(post) {
        const action = ownElements(post, newActionSelector)[0];
        if (action) return action.closest('[role="group"]') || action.parentElement;

        const legacyAction = ownElements(post, legacyActionSelector)[0];
        if (legacyAction) return legacyAction.closest('[role="group"]');
        if (post.matches('[data-testid="tweet"]')) return ownElements(post, 'div[role="group"]').at(-1);
        return null;
    }

    function getPhotoFiles(post) {
        const linkedImages = new Set();
        for (const link of ownElements(post, 'a[href*="/photo/"]')) {
            // X can render the photo and its clickable overlay as siblings.
            const image = link.querySelector('img') || link.parentElement.querySelector('img');
            if (image) linkedImages.add(image);
        }

        const files = new Map();
        for (const image of ownElements(post, 'img')) {
            const inPhotoContainer = image.closest('[data-testid="tweetPhoto"], [data-testid="tweetCardPhoto"]');
            const inNewPhotoContainer = image.matches('[data-slot="xds-context-menu-trigger"] img[srcset*="pbs.twimg.com/media/"]');
            if (!linkedImages.has(image) && !inPhotoContainer && !inNewPhotoContainer) continue;

            const srcset = image.srcset.split(',').map(candidate => candidate.trim().split(/\s+/)[0]);
            const source = [image.src, image.currentSrc, ...srcset].find(url =>
                /^https:\/\/pbs\.twimg\.com\/media\/[\w-]+(?:[.?#]|$)/.test(url)
            );
            if (!source) continue;

            const url = new URL(source);
            const [, id, suffix] = url.pathname.match(/^\/media\/([\w-]+)(?:\.(\w+))?$/) || [];
            if (!id) continue;
            const format = (url.searchParams.get('format') || suffix || '').toLowerCase();
            const ext = /^(?:jpe?g|png|gif)$/.test(format) ? format : 'jpg';
            const original = 'https://pbs.twimg.com/media/' + id + '?format=' + ext + '&name=orig';
            files.set(id, { url: original, ext });
        }
        return Array.from(files.values());
    }

    function isMp4(url) {
        return typeof url === 'string' && /^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:[?#]|$)/i.test(url);
    }

    function scanMedia(post) {
        const images = getPhotoFiles(post);
        const players = ownElements(post, 'video');
        const posters = players.map(video => video.poster).filter(Boolean);
        const videos = players.map(video =>
            [video.currentSrc, video.src, ...Array.from(video.querySelectorAll('source'), source => source.src)].find(isMp4)
        );
        const videoLinks = new Set(ownElements(post, 'a[href*="/video/"]').map(link => link.pathname));
        const needsVideoLookup = videos.some(url => !url) || videoLinks.size > videos.length;
        const directVideos = videos.filter(Boolean);
        if (!images.length && !directVideos.length && !needsVideoLookup) return null;
        const info = getPostInfo(post);
        return info && { info, images, directVideos, needsVideoLookup, posters };
    }

    function collectMedia(post) {
        // Embedded posts do not have their own action bar. Use their own IDs and filenames.
        return [post, ...post.querySelectorAll('article')].filter(article => article === post || !findActionBar(article))
            .map(scanMedia).filter(Boolean);
    }

    function request(url, responseType, idleTimeout = 0) {
        let idleTimer;
        return new Promise((resolve, reject) => {
            let transfer;
            let bytesReceived = 0;
            function resetIdleTimer() {
                clearTimeout(idleTimer);
                idleTimer = setTimeout(() => {
                    reject(new Error('Video download stalled'));
                    transfer?.abort();
                }, idleTimeout);
            }

            // Large videos can take much longer than a metadata request while still making progress.
            if (idleTimeout) resetIdleTimer();
            transfer = GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType,
                anonymous: true,
                timeout: idleTimeout ? 0 : requestTimeout,
                onprogress: idleTimeout ? ({ loaded }) => {
                    if (loaded > bytesReceived) {
                        bytesReceived = loaded;
                        resetIdleTimer();
                    }
                } : undefined,
                onload(response) {
                    if (response.status >= 200 && response.status < 300) resolve(response);
                    else reject(new Error('HTTP ' + response.status));
                },
                onerror: () => reject(new Error('Network error')),
                ontimeout: () => reject(new Error('Request timed out')),
                onabort: () => reject(new Error('Request aborted')),
            });
        }).finally(() => clearTimeout(idleTimer));
    }

    function bestMp4Urls(media = []) {
        return media.filter(item => item.type === 'video' || item.type === 'animated_gif')
            .map(item => (item.video_info?.variants || []).filter(variant => isMp4(variant.url))
                .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0]?.url)
            .filter(Boolean);
    }

    // The signed-in client can load tweets exclusively via XHR and play blob URLs.
    function cacheTweetVideos(data) {
        const pending = [data];
        while (pending.length) {
            const item = pending.pop();
            if (!item || typeof item !== 'object') continue;
            const media = item.legacy?.extended_entities?.media ?? item.media_entities2;
            if (typeof item.rest_id === 'string') {
                const repost = item.legacy?.retweeted_status_result?.result ?? item.retweeted_status_result?.result;
                const quote = item.quoted_status_result?.result;
                const repostId = (repost?.tweet ?? repost)?.rest_id ?? item.legacy?.retweeted_status_id_str;
                const quoteId = (quote?.tweet ?? quote)?.rest_id ?? item.legacy?.quoted_status_id_str;
                const urls = Array.isArray(media) ? bestMp4Urls(media) : [];
                if (urls.length || repostId || quoteId) {
                    const previous = videoCache.get(item.rest_id);
                    videoCache.delete(item.rest_id);
                    videoCache.set(item.rest_id, {
                        urls: urls.length ? urls : previous?.urls ?? [],
                        repostId: repostId ?? previous?.repostId,
                        quoteId: quoteId ?? previous?.quoteId,
                    });
                    if (videoCache.size > 500) videoCache.delete(videoCache.keys().next().value);
                }
            }
            // Quoted tweets and replies have their own rest_id.
            for (const child of Object.values(item)) {
                if (child && typeof child === 'object') pending.push(child);
            }
        }
    }

    function readGraphqlResponse() {
        try {
            if (this.status !== 200 || !/^https:\/\/(?:api\.)?(?:x|twitter)\.com\/(?:i\/api\/)?graphql\//.test(this.responseURL)) return;
            if (this.responseType === 'json') {
                cacheTweetVideos(this.response?.data);
            } else if (!this.responseType || this.responseType === 'text') {
                const text = this.responseText;
                if (text.includes('video_info')) cacheTweetVideos(JSON.parse(text).data);
            }
        } catch (error) {
            console.debug('[TMD] Could not read GraphQL video metadata:', error);
        }
    }

    function observeGraphql() {
        try {
            const prototype = unsafeWindow.XMLHttpRequest.prototype;
            const send = prototype.send;
            function sendAndObserve(...args) {
                try {
                    EventTarget.prototype.addEventListener.call(this, 'loadend', readGraphqlResponse, { once: true });
                } catch (error) {
                    console.debug('[TMD] Could not observe request:', error);
                }
                return Reflect.apply(send, this, args);
            }
            // Firefox requires exporting sandbox functions into the page compartment.
            prototype.send = typeof exportFunction === 'function'
                ? exportFunction(sendAndObserve, unsafeWindow) : sendAndObserve;
        } catch (error) {
            console.debug('[TMD] Could not observe X requests:', error);
        }
    }

    async function getEmbeddedVideoUrls(id) {
        const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/[.0]/g, '');
        const query = new URLSearchParams({ id, lang: 'en', token });
        const response = await request('https://cdn.syndication.twimg.com/tweet-result?' + query, 'text');
        const post = JSON.parse(response.responseText ?? response.response);
        return post.id_str === id ? bestMp4Urls(post.mediaDetails) : [];
    }

    async function getPageVideoUrls(media) {
        const { info } = media;
        // When embeds omit a video, use the data X returns for the post in this session.
        const response = await fetch(info.path, { signal: AbortSignal.timeout(requestTimeout) });
        if (!response.ok) throw new Error('Post page returned HTTP ' + response.status);
        const html = await response.text();
        cachePageVideos(html);
        return cachedVideoUrls(media);
    }

    function cachePageVideos(html) {
        for (const [, attributes, script] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
            if (/\bdata-graphql-request-stream\b/i.test(attributes)) {
                // X sends batches of requests and results as plain JSON, sometimes in separate tags.
                try {
                    const batch = JSON.parse(script);
                    for (const message of batch) {
                        const data = message?.result?.value?.data;
                        if (data) cacheTweetVideos(data);
                    }
                } catch (error) {
                    console.debug('[TMD] Could not parse a GraphQL stream batch:', error);
                }
                continue;
            }

            // Older pages embed JSON in a quoted JS string. Never execute the page scripts.
            if (!script.includes('tweet_result_by_rest_id')) continue;
            for (const [, encoded] of script.matchAll(/\bkind:\s*(?:0|"Result\.Ok"),\s*value:\s*("(?:[^"\\]|\\.)*")/g)) {
                try {
                    cacheTweetVideos(JSON.parse(JSON.parse(encoded)).data);
                } catch (error) {
                    console.debug('[TMD] Could not parse a post data payload:', error);
                }
            }
        }
    }

    function cachedVideoUrls(media) {
        const entry = videoCache.get(media.info.id);
        if (!entry) return [];
        const original = videoCache.get(entry.repostId) ?? entry;
        const urls = original.urls.length ? original.urls : entry.urls;
        if (!media.needsVideoLookup) return urls;

        // X sometimes renders a quote's player inside the outer article without a permalink.
        const quoted = videoCache.get(original.quoteId)?.urls ?? [];
        if (!urls.length) return quoted;
        if (!quoted.length) return urls;

        // When both posts contain video, include only quoted clips shown in this article.
        const keys = new Set(media.posters.map(url =>
            url.match(/\/(amplify_video|ext_tw_video)_thumb\/(\d+)\//)?.slice(1).join('/')
        ).filter(Boolean));
        return urls.concat(quoted.filter(url => keys.has(new URL(url).pathname.split('/').slice(1, 3).join('/'))));
    }

    async function resolveVideos(media) {
        const cached = cachedVideoUrls(media);
        if (!cached.length && !media.needsVideoLookup) return media.directVideos;

        const embedded = cached.length ? cached : await getEmbeddedVideoUrls(media.info.id).catch(() => []);
        const resolved = embedded.length ? embedded : await getPageVideoUrls(media).catch(() => []);
        if (!resolved.length && !media.directVideos.length) throw new Error('X did not provide a downloadable MP4');

        // The same video can appear both in the player and in the metadata at another bitrate.
        const videos = new Map();
        for (const url of [...resolved, ...media.directVideos]) {
            const path = new URL(url).pathname;
            const key = path.match(/^\/(?:ext_tw_video|amplify_video)\/\d+/)?.[0] || path;
            if (!videos.has(key)) videos.set(key, url);
        }
        return Array.from(videos.values());
    }

    async function downloadVideo(url, filename) {
        const mode = typeof GM_info === 'undefined' ? undefined : GM_info.downloadMode;
        if (typeof GM_download !== 'function' || (mode && mode !== 'browser')) return false;

        // Let the browser write the MP4 to disk without buffering the entire file in the script.
        return new Promise((resolve, reject) => {
            GM_download({
                url,
                name: filename,
                anonymous: true,
                onload: () => resolve(true),
                onerror({ error, details } = {}) {
                    if (['not_enabled', 'not_permitted', 'not_supported', 'not_whitelisted'].includes(error)) {
                        resolve(false);
                    } else {
                        reject(new Error(typeof details === 'string' ? details : (error || 'Video download failed')));
                    }
                },
                ontimeout: () => reject(new Error('Video download timed out')),
            });
        });
    }

    async function downloadFile(url, filename) {
        const video = isMp4(url);
        if (video && await downloadVideo(url, filename)) return;

        const response = await request(url, 'blob', video ? videoIdleTimeout : 0);
        const blobUrl = URL.createObjectURL(response.response);
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = filename;
        link.hidden = true;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    }

    async function downloadPost(post) {
        const media = collectMedia(post);
        if (!media.length) throw new Error('No downloadable media in this post');

        let failure;
        for (const item of media) {
            const { info, images } = item;
            const videos = await resolveVideos(item).catch(error => {
                failure = error;
                return [];
            });
            const files = [...images, ...videos.map(url => ({ url, ext: 'mp4' }))];
            for (const [index, file] of files.entries()) {
                const basename = [info.username, info.date, info.id].filter(Boolean).join('_');
                const suffix = files.length > 1 ? '_' + (index + 1) : '';
                await downloadFile(file.url, basename + suffix + '.' + file.ext).catch(error => { failure = error; });
            }
        }
        if (failure) throw failure;
    }

    async function toPng(image) {
        if (image.type === 'image/png') return image;

        const bitmap = await createImageBitmap(image);
        try {
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            canvas.getContext('2d').drawImage(bitmap, 0, 0);
            return await new Promise((resolve, reject) => {
                canvas.toBlob(png => {
                    if (png) resolve(png);
                    else reject(new Error('Could not encode the image as PNG'));
                }, 'image/png');
            });
        } finally {
            bitmap.close();
        }
    }

    async function copyPostImage(post) {
        const image = collectMedia(post).find(item => item.images.length)?.images[0];
        if (!image) throw new Error('No image in this post');
        if (!navigator.clipboard?.write || typeof ClipboardItem !== 'function') {
            throw new Error('Image clipboard is unavailable in this browser');
        }

        // Start writing while the click is still active. The image data can arrive later.
        const png = request(image.url, 'blob').then(response => toPng(response.response));
        const item = new ClipboardItem({ 'image/png': png });
        await Promise.all([navigator.clipboard.write([item]), png]);
    }

    function createAction(label, iconPath, run, { successIcon, busyLabel } = {}) {
        const button = document.createElement('button');
        button.className = 'tmd-action-item';
        button.type = 'button';
        button.title = label;
        button.setAttribute('aria-label', label);

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const icon = document.createElementNS(svg.namespaceURI, 'path');
        icon.setAttribute('d', iconPath);
        svg.append(icon);
        button.append(svg);

        let resetIcon;
        button.addEventListener('click', async event => {
            event.preventDefault();
            event.stopPropagation();
            button.disabled = true;
            if (busyLabel) {
                button.setAttribute('aria-busy', 'true');
                button.setAttribute('aria-label', busyLabel);
                button.title = busyLabel;
            }
            try {
                await run();
                if (successIcon) {
                    clearTimeout(resetIcon);
                    icon.setAttribute('d', successIcon);
                    resetIcon = setTimeout(() => icon.setAttribute('d', iconPath), 1500);
                }
            } catch (error) {
                console.error('[TMD] ' + label + ' failed:', error);
                alert(label + ' failed: ' + error.message);
            } finally {
                if (busyLabel) {
                    button.removeAttribute('aria-busy');
                    button.setAttribute('aria-label', label);
                    button.title = label;
                }
                button.disabled = false;
            }
        });
        return button;
    }

    function updateActions(post) {
        if (!post.isConnected) return;
        const actionBar = findActionBar(post);
        if (!actionBar) return;

        let actions = actionBar.querySelector(':scope > ' + actionsSelector);
        const media = collectMedia(post);
        if (!media.length) {
            actions?.remove();
            return;
        }

        if (!actions) {
            actions = document.createElement('div');
            actions.className = 'tmd-action-wrapper';
            if (actionBar.querySelector(newActionSelector)) actions.classList.add('tmd-action-wrapper--compact');
            actions.append(createAction('Download media', downloadIcon, () => downloadPost(post), {
                busyLabel: 'Downloading media',
            }));
            actionBar.append(actions);
        }

        let copy = actions.querySelector('.tmd-copy-item');
        const imageCount = media.reduce((count, item) => count + item.images.length, 0);
        if (!imageCount) {
            copy?.remove();
            return;
        }

        if (!copy) {
            copy = createAction('Copy image', copyIcon, () => copyPostImage(post), { successIcon: copiedIcon });
            copy.classList.add('tmd-copy-item');
            actions.append(copy);
        }

        const label = imageCount > 1 ? 'Copy first image' : 'Copy image';
        if (copy.title !== label) {
            copy.title = label;
            copy.setAttribute('aria-label', label);
        }
    }

    function observePosts() {
        GM_addStyle(styles);
        const observer = new MutationObserver(mutations => {
            const posts = new Set();
            for (const mutation of mutations) {
                for (let post = mutation.target.closest('article'); post; post = post.parentElement?.closest('article')) {
                    posts.add(post);
                }
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE) continue;
                    if (node.matches('article')) posts.add(node);
                    node.querySelectorAll('article').forEach(post => posts.add(post));
                }
            }
            posts.forEach(updateActions);
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'srcset', 'href', 'data-href', 'poster', 'data-engagement-action', 'data-testid'],
        });
        document.querySelectorAll('article').forEach(updateActions);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', observePosts, { once: true });
    } else {
        observePosts();
    }
})();
