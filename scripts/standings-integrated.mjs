export const verified2026=[
  '/competition/engagement/454584-coupe-du-district-u14/phase/1/3/classement',
  '/competition/engagement/455739-u15-territoire-f/phase/1/6/classement',
  '/competition/engagement/461480-u15-fem-r1/phase/1/3/classement',
  '/competition/engagement/461475-u18-honneur-f/phase/1/2/classement',
  '/competition/engagement/454583-coupe-du-district-u15/phase/1/11/classement',
  '/competition/engagement/454576-coupe-du-conseil-departemental-nord/phase/1/1/classement',
  '/competition/engagement/454557-coupe-feminines-u15f-foot-a-8/phase/1/1/classement',
  '/competition/engagement/455737-u18-territoire-f/phase/1/8/classement',
  '/competition/engagement/454541-u15-district-b/phase/1/3/classement',
  '/competition/engagement/454537-u15-territoire/phase/1/2/classement',
  '/competition/engagement/454545-u14-district-a/phase/1/2/classement',
  '/competition/engagement/454552-feminines-u18-a-8-ca-tlse-31/phase/1/1/classement',
  '/competition/engagement/454408-senior-departemental-4-11teamsports/phase/1/3/classement',
  '/competition/engagement/454409-senior-departemental-5-11teamsports/phase/1/5/classement'
];

export async function browserCollectStandings(_saved, clubNo, clubCode, seasonStartYear, knownCompetitions = [], poolLabels = {}, environment = {document, location, DOMParser, fetch}) {
  const {document, location, DOMParser, fetch} = environment;
  const targets=new Map();
  const directTeamTargets=new Map();

  const addDirectTeamTarget=rawId=>{
    const teamId=String(rawId||'').trim();
    if(!teamId||!teamId.includes(`_${clubNo}_`))return;

    directTeamTargets.set(teamId,{
      team_fff_id:teamId,
      url:
        `${location.origin}/competition/club/`
        +`${clubCode}-f-c-escalquens/equipe/`
        +`${encodeURIComponent(teamId)}/classement`
    });
  };

  const discoverTeamsFromSavedMatches=()=>{
    const season=Number(seasonStartYear)||0;
    const pattern=
      season
        ?new RegExp(
            `\\b${season}_${clubNo}_[A-Z0-9]+(?:_[A-Z0-9]+)*\\b`,
            'gi'
          )
        :new RegExp(
            `\\b\\d{4}_${clubNo}_[A-Z0-9]+(?:_[A-Z0-9]+)*\\b`,
            'gi'
          );

    for(const saved of _saved||[]){
      const id=String(saved?.id||'');

      if(
        Number(saved?.status)!==200
        ||!(
          id.startsWith('fce-matches-')
          ||id.startsWith('fce-detail-')
        )
      ){
        continue;
      }

      const raw=
        typeof saved.body==='string'
          ?saved.body
          :JSON.stringify(saved.body||{});

      for(const match of raw.matchAll(pattern)){
        addDirectTeamTarget(match[0]);
      }

      let payload;

      try{
        payload=
          typeof saved.body==='string'
            ?JSON.parse(saved.body)
            :saved.body;
      }catch{
        continue;
      }

      const members=
        Array.isArray(payload)
          ?payload
          :payload?.['hydra:member']
            ||payload?.items
            ||payload?.data
            ||[payload];

      for(const wrapper of members){
        const item=
          wrapper?.donneesFormatees
          ||wrapper
          ||{};

        for(const side of [item.recevant,item.visiteur]){
          if(String(side?.club?.clNo||'')===String(clubNo)){
            addDirectTeamTarget(side?.equipe?.id);
          }
        }
      }
    }
  };

  const addTarget=raw=>{
    try{
      const url=new URL(raw,location.origin);

      const match=url.pathname.match(
        /\/competition\/engagement\/([^/]+)\/phase\/(\d+)\/(\d+)(?:\/[^?#]*)?/
      );

      if(!match)return;

      const [,engagement,phase,pool]=match;

      const cpNo=Number(
        engagement.match(/^\d+/)?.[0]||0
      );

      if(!cpNo)return;

      const competitionSlug=
        engagement.replace(/^\d+-?/,'');

      const classementUrl=
        `${location.origin}/competition/engagement/`+
        `${engagement}/phase/${phase}/${pool}/classement`;

      targets.set(
        `${engagement}:${phase}:${pool}`,
        {
          url:classementUrl,
          engagement,
          cpNo,
          phase:Number(phase),
          pool:Number(pool),
          competitionSlug
        }
      );

    }catch{}
  };


  /*
   * Découverte dynamique.
   *
   * On inspecte d'abord le DOM déjà rendu, puis on recharge le HTML
   * de la page club dans LA MÊME session navigateur ZenRows.
   *
   * Cela permet de détecter automatiquement de nouveaux engagements
   * au fil de la saison sans modifier ce script.
   */
  const scanDocument=doc=>{
    doc
      .querySelectorAll('a[href]')
      .forEach(
        link=>addTarget(
          link.getAttribute('href')
        )
      );
  };


  const scanHtml=html=>{
    if(!html)return;

    try{
      const doc=
        new DOMParser()
          .parseFromString(
            html,
            'text/html'
          );

      scanDocument(doc);
    }catch{}


    for(
      const match
      of String(html).matchAll(
        /\/competition\/engagement\/[^"'\\s<]+\/phase\/\d+\/\d+\/(?:accueil|classement|resultats-et-calendrier)/g
      )
    ){
      addTarget(match[0]);
    }
  };


  discoverTeamsFromSavedMatches();

  const discovery={
    dom:0,
    fetched:0,
    fallback:0,
    teams:directTeamTargets.size,
    details:
      (_saved||[])
        .filter(
          item=>
            Number(item?.status)===200
            &&String(item?.id||'')
              .startsWith('fce-detail-')
        )
        .length,
    season:Number(seasonStartYear)||0
  };


  /*
   * Angular peut encore terminer le rendu de la page club.
   * On attend au maximum 1 seconde, sans faire échouer
   * la collecte si aucun lien n'apparaît.
   */
  for(
    let attempt=0;
    attempt<4
    && !document.querySelector(
      'a[href*="/competition/engagement/"]'
    );
    attempt++
  ){
    await new Promise(
      resolve=>setTimeout(resolve,250)
    );
  }


  scanDocument(document);
  scanHtml(
    document.documentElement.innerHTML
  );

  discovery.dom=
    targets.size;


  /*
   * Le DOM visible par ZenRows n'est pas toujours aussi complet
   * que celui d'un navigateur classique. Le HTML de la page club
   * est donc relu explicitement sans nouveau crédit ZenRows.
   */
  try{

    const response=
      await fetch(
        location.href,
        {
          credentials:'include',
          signal:AbortSignal.timeout(5000),
          headers:{
            Accept:
              'text/html,application/xhtml+xml'
          }
        }
      );

    if(response.ok){

      const before=
        targets.size;

      scanHtml(
        await response.text()
      );

      discovery.fetched=
        targets.size-before;
    }

  }catch{}


  const before = targets.size;
  knownCompetitions.forEach(addTarget);
  discovery.fallback = targets.size - before;

  const normalizeHeader=value=>
    String(value||'')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g,'')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g,'');


  const asNumber=value=>{
    const found=
      String(value??'')
        .replace(',','.')
        .match(/-?\d+/);

    return found
      ?Number(found[0])
      :0;
  };


  const titleFromSlug=slug=>
    String(slug||'')
      .replace(/-/g,' ')
      .replace(/\s+/g,' ')
      .trim()
      .toUpperCase();


  const rows=[];
  const diagnostics=[];


  const collectConcurrently=async(items, collect)=>{
    const pending=items.values();
    return (await Promise.all(Array.from({length:Math.min(items.length,4)},async()=>{
      const results=[];
      for(const item of pending)results.push(await collect(item));
      return results;
    }))).flat();
  };

  diagnostics.push(...await collectConcurrently([...targets.values()], async target=>{

    const diagnostic={
      url:target.url,
      status:0,
      rows:0,
      error:''
    };


    try{

      const response=await fetch(
        target.url,
        {
          credentials:'include',
          signal:AbortSignal.timeout(5000),
          headers:{
            Accept:'text/html,application/xhtml+xml'
          }
        }
      );


      diagnostic.status=response.status;

      const html=await response.text();

      if(!response.ok){
        throw new Error(
          `HTTP ${response.status}`
        );
      }


      const doc=
        new DOMParser()
          .parseFromString(
            html,
            'text/html'
          );


      /*
       * La FFF fournit actuellement :
       * - un tableau mobile
       * - un tableau détaillé
       *
       * On garde celui avec le plus de colonnes.
       */
      const candidates=[
        ...doc.querySelectorAll('table')
      ]
        .map(table=>({
          table,

          headers:[
            ...table.querySelectorAll(
              'thead th'
            )
          ].map(
            th=>
              normalizeHeader(
                th.textContent
              )
          )
        }))
        .filter(
          candidate=>
            candidate.headers.includes('equipe')
            &&candidate.headers.includes('pts')
        )
        .sort(
          (a,b)=>
            b.headers.length-a.headers.length
        );


      const selected=candidates[0];

      if(!selected){
        diagnostic.error=
          'Pas de tableau de classement';

        return diagnostic;
      }


      const headers=selected.headers;


      const teamIndex=
        headers.indexOf('equipe');

      const pointsIndex=
        headers.indexOf('pts');

      const playedIndex=
        headers.indexOf('j');

      const wonIndex=
        headers.indexOf('g');

      const drawnIndex=
        headers.indexOf('n');

      const lostIndex=
        headers.indexOf('p');

      const goalsForIndex=
        headers.indexOf('bp');

      const goalsAgainstIndex=
        headers.indexOf('bc');


      /*
       * Exemple vérifié :
       * POULE F
       */
      let poolLabel=
        (
          doc.querySelector(
            'select option[selected]'
          )
          ||doc.querySelector(
            'select option:checked'
          )
        )
          ?.textContent
          ?.replace(/\s+/g,' ')
          ?.trim()
        ||'';


      if(!/^poule\s+[\w -]+$/i.test(poolLabel)){

        const possible=[
          ...doc.querySelectorAll(
            'h1,h2,h3,h4,label,strong'
          )
        ]
          .map(
            node=>
              (
                node.textContent
                ||''
              )
                .replace(/\s+/g,' ')
                .trim()
          )
          .find(
            value=>
              /^poule\b/i.test(value)
          );

        const calendarPath=new URL(target.url).pathname.replace(/\/classement$/, '/resultats-et-calendrier');
        poolLabel=poolLabels[calendarPath]||possible||`Poule ${target.pool}`;
      }


      /*
       * Le slug officiel de l'URL correspond
       * au nom de compétition.
       */
      const competitionName=
        titleFromSlug(
          target.competitionSlug
        );


      /*
       * La ligne Escalquens contient un lien du type :
       *
       * /competition/club/.../equipe/2026_101544_U15F_5
       *
       * Cet identifiant est exactement celui enregistré dans
       * team_competitions. Il permet donc de rattacher le
       * classement à la bonne équipe, y compris pour les coupes.
       */
      const clubRow=[
        ...selected.table.querySelectorAll(
          'tbody tr'
        )
      ].find(
        tr=>
          /escalquens/i.test(
            tr.textContent||''
          )
      );


      const clubTeamHref=
        clubRow
          ?.querySelector(
            'a[href*="/equipe/"]'
          )
          ?.getAttribute('href')
        ||'';


      const clubTeamFffId=
        clubTeamHref.match(
          /\/equipe\/([^/?#]+)/
        )?.[1]
        ||'';


      diagnostic.team_fff_id=
        clubTeamFffId;


      const tableRows=[
        ...selected.table.querySelectorAll(
          'tbody tr'
        )
      ]
        .map(
          (tr,index)=>{

            const cells=[
              ...tr.querySelectorAll('td')
            ].map(
              td=>
                (
                  td.textContent
                  ||''
                )
                  .replace(/\s+/g,' ')
                  .trim()
            );


            const teamName=
              cells[teamIndex]
              ||'';


            if(!teamName){
              return null;
            }


            return {
              source:'fff',

              phase_id:
                `${target.engagement}:`+
                `${target.phase}:`+
                `${target.pool}`,

              /*
               * Le rattachement à notre équipe
               * sera fait côté Worker via
               * compétition + poule.
               */
              team_fff_id:
                clubTeamFffId,

              category_code:'',
              team_number:'',

              competition_name:
                competitionName,

              pool_label:
                poolLabel,

              source_url:
                target.url,

              team_name:
                teamName,

              position:
                asNumber(cells[0])
                ||index+1,

              played:
                playedIndex>=0
                  ?asNumber(cells[playedIndex])
                  :0,

              won:
                wonIndex>=0
                  ?asNumber(cells[wonIndex])
                  :0,

              drawn:
                drawnIndex>=0
                  ?asNumber(cells[drawnIndex])
                  :0,

              lost:
                lostIndex>=0
                  ?asNumber(cells[lostIndex])
                  :0,

              goals_for:
                goalsForIndex>=0
                  ?asNumber(cells[goalsForIndex])
                  :0,

              goals_against:
                goalsAgainstIndex>=0
                  ?asNumber(cells[goalsAgainstIndex])
                  :0,

              points:
                pointsIndex>=0
                  ?asNumber(cells[pointsIndex])
                  :0,

              raw_json:{
                headers,
                cells
              }
            };
          }
        )
        .filter(Boolean);


      /*
       * Les pages de coupe peuvent avoir
       * une URL /classement sans classement
       * utile pour Escalquens.
       */
      if(
        !tableRows.some(
          row=>
            /escalquens/i.test(
              row.team_name
            )
        )
      ){
        diagnostic.error=
          'FC Escalquens absent';

      }else{

        diagnostic.rows=
          tableRows.length;

        rows.push(
          ...tableRows
        );
      }


    }catch(error){

      diagnostic.error=
        String(
          error?.message
          ||error
        );
    }


    return diagnostic;
  }));



  const parsedTeamIds=
    new Set(
      diagnostics
        .filter(item=>item.rows>0&&item.team_fff_id)
        .map(item=>String(item.team_fff_id))
    );

  const remainingTeams=[...directTeamTargets.values()].filter(target=>!parsedTeamIds.has(target.team_fff_id));
  diagnostics.push(...await collectConcurrently(remainingTeams, async target=>{

    const diagnostic={
      url:target.url,
      status:0,
      rows:0,
      error:'',
      team_fff_id:target.team_fff_id,
      discovery:'team-direct'
    };

    try{
      const response=await fetch(
        target.url,
        {
          credentials:'include',
          signal:AbortSignal.timeout(5000),
          headers:{Accept:'text/html,application/xhtml+xml'}
        }
      );

      diagnostic.status=response.status;
      const html=await response.text();

      if(!response.ok)throw new Error(`HTTP ${response.status}`);

      const doc=new DOMParser().parseFromString(html,'text/html');

      const candidates=[...doc.querySelectorAll('table')]
        .map(table=>({
          table,
          headers:[...table.querySelectorAll('thead th')]
            .map(th=>normalizeHeader(th.textContent))
        }))
        .filter(candidate=>
          candidate.headers.includes('equipe')
          &&candidate.headers.includes('pts')
        )
        .sort((a,b)=>b.headers.length-a.headers.length);

      const selected=candidates[0];

      if(!selected){
        diagnostic.error='Pas de tableau de classement';
        return diagnostic;
      }

      const headers=selected.headers;
      const teamIndex=headers.indexOf('equipe');
      const pointsIndex=headers.indexOf('pts');
      const playedIndex=headers.indexOf('j');
      const wonIndex=headers.indexOf('g');
      const drawnIndex=headers.indexOf('n');
      const lostIndex=headers.indexOf('p');
      const goalsForIndex=headers.indexOf('bp');
      const goalsAgainstIndex=headers.indexOf('bc');

      const headings=[...doc.querySelectorAll('h1,h2,h3,h4,strong')]
        .map(node=>String(node.textContent||'').replace(/\s+/g,' ').trim())
        .filter(Boolean);

      const classementHeading=
        headings.find(value=>/^classement\s+/i.test(value))
        ||'';

      const competitionName=
        classementHeading.replace(/^classement\s*/i,'').trim()
        ||`Équipe ${target.team_fff_id}`;

      const poolHeading=
        headings.find(value=>/\bpoule\s+[a-z0-9]+/i.test(value))
        ||'';

      const poolLabel=
        poolHeading.match(/\bpoule\s+[a-z0-9]+/i)?.[0]
        ||'';

      const phaseId=
        `team:${target.team_fff_id}:`
        +(normalizeHeader(competitionName)||'classement');

      const tableRows=[...selected.table.querySelectorAll('tbody tr')]
        .map((tr,index)=>{
          const cells=[...tr.querySelectorAll('td')]
            .map(td=>String(td.textContent||'').replace(/\s+/g,' ').trim());

          const teamName=cells[teamIndex]||'';
          if(!teamName)return null;

          return {
            source:'fff',
            phase_id:phaseId,
            team_fff_id:target.team_fff_id,
            category_code:'',
            team_number:'',
            competition_name:competitionName,
            pool_label:poolLabel,
            source_url:target.url,
            team_name:teamName,
            position:asNumber(cells[0])||index+1,
            played:playedIndex>=0?asNumber(cells[playedIndex]):0,
            won:wonIndex>=0?asNumber(cells[wonIndex]):0,
            drawn:drawnIndex>=0?asNumber(cells[drawnIndex]):0,
            lost:lostIndex>=0?asNumber(cells[lostIndex]):0,
            goals_for:goalsForIndex>=0?asNumber(cells[goalsForIndex]):0,
            goals_against:goalsAgainstIndex>=0?asNumber(cells[goalsAgainstIndex]):0,
            points:pointsIndex>=0?asNumber(cells[pointsIndex]):0,
            raw_json:{headers,cells,discovery:'team-direct'}
          };
        })
        .filter(Boolean);

      if(!tableRows.some(row=>/escalquens/i.test(row.team_name))){
        diagnostic.error='FC Escalquens absent';
      }else{
        diagnostic.rows=tableRows.length;
        rows.push(...tableRows);
        parsedTeamIds.add(target.team_fff_id);
      }
    }catch(error){
      diagnostic.error=String(error?.message||error);
    }

    return diagnostic;
  }));


  const append=(id,data)=>{

    const output=
      document.createElement('script');

    output.type=
      'application/json';

    output.id=id;

    output.textContent=
      JSON.stringify({
        status:200,
        body:data
      });

    document.body.appendChild(
      output
    );
  };


  append(
    'fce-standings',
    rows
  );


  append(
    'fce-standings-meta',
    {
      detected:targets.size,

      parsed:
        diagnostics.filter(
          item=>item.rows>0
        ).length,

      rows:
        rows.length,

      discovery,

      results:diagnostics
    }
  );
}
