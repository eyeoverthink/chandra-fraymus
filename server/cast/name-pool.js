// The Cast — name ideas from many cultures. Measured 2026-12-06: asked to invent names, qwen3:14b built nearly every
// one from the same few fantasy pieces (Vael-, Veyr-, Sol-, Voss, Venn) and 30 of 66 agents failed three tries because
// of it. Each agent is now shown a few unused ideas, drawn by code from these lists; it may take one, adapt it, or invent
// its own. A first name is always paired with a surname from the same group, so a suggestion reads as one person.
// Common given names and surnames only; the real-person check still runs on whatever name is chosen.
import { createHash } from 'node:crypto';
import { nameClash } from './self-design.js';

export const NAME_GROUPS = {
  irish: { first: ['Aoife', 'Ciarán', 'Niamh', 'Declan', 'Saoirse', 'Oisín', 'Róisín', 'Fergal', 'Orla', 'Cormac'], last: ['Byrne', 'Doherty', 'Gallagher', 'Kavanagh', 'Lynch', 'McCarthy', 'Nolan', 'Quinlan', 'Brennan', 'Fitzgerald'] },
  nigerian: { first: ['Adaeze', 'Chidi', 'Folake', 'Emeka', 'Ngozi', 'Tunde', 'Ifeoma', 'Babajide', 'Kemi', 'Obinna'], last: ['Okafor', 'Adeyemi', 'Eze', 'Balogun', 'Nwosu', 'Okonkwo', 'Afolabi', 'Chukwu', 'Ogunleye', 'Uche'] },
  japanese: { first: ['Haruka', 'Kenji', 'Yuki', 'Daisuke', 'Aiko', 'Takumi', 'Emi', 'Ryota', 'Naoko', 'Shun'], last: ['Takahashi', 'Kobayashi', 'Matsuda', 'Inoue', 'Fujita', 'Ishikawa', 'Nakamura', 'Ogawa', 'Sakai', 'Hayashi'] },
  mexican: { first: ['Ximena', 'Mateo', 'Valeria', 'Santiago', 'Lucía', 'Emiliano', 'Renata', 'Diego', 'Itzel', 'Joaquín'], last: ['Hernández', 'Vargas', 'Castillo', 'Mendoza', 'Ortega', 'Navarro', 'Guerrero', 'Salazar', 'Cervantes', 'Ibarra'] },
  indian: { first: ['Ananya', 'Rohan', 'Kavya', 'Arjun', 'Meera', 'Vikram', 'Ishita', 'Aditya', 'Priya', 'Nikhil'], last: ['Iyer', 'Kulkarni', 'Banerjee', 'Menon', 'Reddy', 'Deshpande', 'Chatterjee', 'Nair', 'Joshi', 'Pillai'] },
  polish: { first: ['Agnieszka', 'Tomasz', 'Zofia', 'Marek', 'Kasia', 'Piotr', 'Magda', 'Wojciech', 'Ewa', 'Jakub'], last: ['Nowak', 'Kowalczyk', 'Wiśniewski', 'Zielińska', 'Lewandowski', 'Wójcik', 'Kamiński', 'Szymańska', 'Dąbrowski', 'Mazur'] },
  korean: { first: ['Jiwoo', 'Minjun', 'Seoyeon', 'Hyunwoo', 'Yuna', 'Dohyun', 'Haeun', 'Jaewon', 'Sora', 'Taeyang'], last: ['Kang', 'Yoon', 'Jang', 'Lim', 'Han', 'Shin', 'Seo', 'Kwon', 'Hwang', 'Baek'] },
  arabic: { first: ['Layla', 'Omar', 'Yasmin', 'Karim', 'Nour', 'Tariq', 'Salma', 'Faris', 'Rania', 'Samir'], last: ['Haddad', 'Mansour', 'Khalil', 'Nasser', 'Saleh', 'Aziz', 'Farouk', 'Hamdan', 'Rahman', 'Sabbagh'] },
  swedish: { first: ['Astrid', 'Linnea', 'Oskar', 'Freja', 'Henrik', 'Saga', 'Nils', 'Ebba', 'Gustav', 'Maja'], last: ['Lindqvist', 'Bergström', 'Holmberg', 'Sandberg', 'Nyström', 'Ekman', 'Forsberg', 'Wallin', 'Lundgren', 'Sjöberg'] },
  brazilian: { first: ['Beatriz', 'Thiago', 'Larissa', 'Rafael', 'Camila', 'Gustavo', 'Juliana', 'Leandro', 'Fernanda', 'Caio'], last: ['Oliveira', 'Carvalho', 'Ribeiro', 'Almeida', 'Moreira', 'Barbosa', 'Teixeira', 'Cardoso', 'Pereira', 'Lacerda'] },
  vietnamese: { first: ['Linh', 'Minh', 'Thao', 'Quang', 'Hoa', 'Duc', 'Mai', 'Tuan', 'Lan', 'Khoa'], last: ['Nguyen', 'Tran', 'Pham', 'Hoang', 'Vu', 'Dang', 'Bui', 'Do', 'Ngo', 'Duong'] },
  greek: { first: ['Eleni', 'Nikos', 'Katerina', 'Yannis', 'Sofia', 'Dimitris', 'Ioanna', 'Kostas', 'Despina', 'Stavros'], last: ['Papadopoulos', 'Georgiou', 'Antoniou', 'Christodoulou', 'Konstantinou', 'Pappas', 'Karras', 'Mavros', 'Stavrou', 'Vlachos'] },
  kenyan: { first: ['Wanjiru', 'Otieno', 'Achieng', 'Kamau', 'Nyambura', 'Mwangi', 'Akinyi', 'Kiprono', 'Njeri', 'Omondi'], last: ['Odhiambo', 'Kariuki', 'Wekesa', 'Chege', 'Mutua', 'Kipchoge', 'Ndungu', 'Owino', 'Kibet', 'Wairimu'] },
  scottish: { first: ['Isla', 'Callum', 'Morven', 'Euan', 'Ailsa', 'Fraser', 'Kirsty', 'Lachlan', 'Shona', 'Rory'], last: ['MacLeod', 'Campbell', 'Robertson', 'Sutherland', 'Munro', 'Fraser', 'Ross', 'Douglas', 'Henderson', 'Gillespie'] },
  turkish: { first: ['Elif', 'Emre', 'Zeynep', 'Burak', 'Ayşe', 'Kerem', 'Defne', 'Onur', 'Selin', 'Mert'], last: ['Yılmaz', 'Demir', 'Şahin', 'Çelik', 'Aydın', 'Özdemir', 'Arslan', 'Doğan', 'Kılıç', 'Aksoy'] },
  ukrainian: { first: ['Oksana', 'Bohdan', 'Iryna', 'Taras', 'Solomiya', 'Andriy', 'Halyna', 'Ostap', 'Larysa', 'Yarema'], last: ['Kovalenko', 'Shevchenko', 'Bondarenko', 'Tkachenko', 'Kravchenko', 'Moroz', 'Lysenko', 'Marchenko', 'Rudenko', 'Savchenko'] },
};

const hash = s => parseInt(createHash('sha1').update(String(s)).digest('hex').slice(0, 8), 16);

/**
 * Up to `n` name ideas none of which clash with `taken` (nameClash's rules) or with each other, spread over different
 * groups. Deterministic for a given key (agent id + attempt), so a retry shows different ideas.
 */
export function suggestNames(taken = [], key = '', n = 6) {
  const groups = Object.keys(NAME_GROUPS);
  let r = hash(key) || 1;
  const next = () => { r = (Math.imul(r, 1103515245) + 12345) >>> 0; return r; };
  const out = [];
  const order = groups.slice().sort((a, b) => hash(key + a) - hash(key + b));
  for (let round = 0; round < 6 && out.length < n; round++) {
    for (const g of order) {
      if (out.length >= n) break;
      const { first, last } = NAME_GROUPS[g];
      const name = `${first[next() % first.length]} ${last[next() % last.length]}`;
      if (!nameClash(name, [...taken, ...out])) out.push(name);
    }
  }
  return out;
}
